package com.kozu.dshremote

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionSpec
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.TlsVersion
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool

/** The Mac answered, and said no. Everything else that goes wrong is an [IOException]. */
class Refusal(val code: String, message: String) : Exception(message) {
    /** The Mac does not know this phone, or not any more. */
    val isUnpaired get() = code == "dshRemote/unpaired"
}

private val JSON = "application/json".toMediaType()
private val BYTES = "application/octet-stream".toMediaType()

fun json(vararg fields: Pair<String, Any?>) = JSONObject().apply { for ((name, value) in fields) putOpt(name, value) }

/** DSH's own API, as the Mac's connection service passes it on to phones. */
class Hub(address: String, fingerprint: String) {
    private val base = "https://$address/".toHttpUrl()
    private val client: OkHttpClient

    init {
        val (sockets, trust) = Identity.sockets(fingerprint)
        client = OkHttpClient.Builder()
            .sslSocketFactory(sockets, trust)
            // `trust` accepts one certificate only, so its name does not matter.
            .hostnameVerifier { _, _ -> true }
            .connectionSpecs(listOf(ConnectionSpec.Builder(ConnectionSpec.RESTRICTED_TLS).tlsVersions(TlsVersion.TLS_1_3).build()))
            .protocols(listOf(Protocol.HTTP_1_1))
            .followRedirects(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            // The Mac hangs up after 30 seconds of silence.
            .connectionPool(ConnectionPool(5, 20, TimeUnit.SECONDS))
            .build()
    }

    /** Spend the code. Returns the Mac's name. */
    suspend fun pair(secret: String, name: String): String =
        JSONObject(post("pair", json("secret" to secret, "name" to name).toString().toRequestBody(JSON))).getString("name")

    /** Tell the Mac to forget this phone. It hangs up instead of answering. */
    suspend fun leave() {
        runCatching { send(Request.Builder().url(base.resolve("pair")!!).delete().build()) }
    }

    /** One call of DSH's API. */
    suspend fun call(endpoint: String, vararg args: Pair<String, Any?>): Any? = ask("api/$endpoint", endpoint, json("args" to json(*args)))

    /** One that takes a single `request`, as most do. */
    suspend fun request(endpoint: String, vararg fields: Pair<String, Any?>): JSONObject =
        call(endpoint, "request" to json(*fields)) as? JSONObject ?: JSONObject()

    /** Which devices there are, and what is on them. */
    suspend fun devices(): JSONObject = ask("dsh-remote/state", "state", JSONObject()) as JSONObject

    /** Returns the receipt that a message names the file by. */
    suspend fun upload(thread: String, name: String, file: File): String {
        val target = base.newBuilder("api/session/uploadFileBinary")!!.addQueryParameter("sessionId", thread).addQueryParameter("name", name).build()
        val value = valueOf(JSONObject(send(Request.Builder().url(target).post(file.asRequestBody(BYTES)).build())))
        return (value as JSONObject).getString("receiptId")
    }

    private suspend fun ask(path: String, method: String, payload: JSONObject): Any? = withContext(Dispatchers.Default) {
        val body = json("type" to "client-request", "rpcId" to UUID.randomUUID().toString(), "method" to method, "payload" to payload)
        valueOf(JSONObject(post(path, body.toString().toRequestBody(JSON))).getJSONObject("result"))
    }

    private fun valueOf(result: JSONObject): Any? {
        if (result.optBoolean("ok")) return result.opt("value")
        val error = result.optJSONObject("error")
        throw Refusal(error?.optString("code").orEmpty(), error?.optString("message").orEmpty().ifEmpty { "The Mac could not do this" })
    }

    private suspend fun post(path: String, body: RequestBody) = send(Request.Builder().url(base.resolve(path)!!).post(body).build())

    private suspend fun send(request: Request): String {
        val response = suspendCancellableCoroutine { waiting ->
            val call = client.newCall(request)
            waiting.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)
                override fun onResponse(call: Call, response: Response) =
                    // The body still has to arrive, so it is read here rather than on the main thread.
                    runCatching { response.use { it.code to it.body!!.string() } }
                        .fold({ waiting.resume(it) }, { waiting.resumeWithException(it as? IOException ?: IOException(it)) })
            })
        }
        val (status, text) = response
        if (status == 200) return text
        throw refusal(status, text)
    }

    /** One socket for all streams. It ends when the network does, and is not used again after that. */
    fun connect(): Mux = Mux { listener -> client.newWebSocket(Request.Builder().url(base.resolve("api/remote.mux")!!).build(), listener) }

    fun close() = client.dispatcher.executorService.run {
        // TLS says goodbye over the network, which Android does not allow on the main thread.
        execute { client.connectionPool.evictAll() }
        shutdown()
    }
}

private fun refusal(status: Int, text: String) = try {
    JSONObject(text).let { Refusal(it.optString("code"), it.optString("message").ifEmpty { "The Mac answered with $status" }) }
} catch (_: JSONException) {
    Refusal("http/$status", "The Mac answered with $status")
}

class Mux(open: (WebSocketListener) -> WebSocket) {
    private val streams = ConcurrentHashMap<String, Channel<JSONObject>>()

    @Volatile
    private var ended: Throwable? = null

    private val socket = open(object : WebSocketListener() {
        override fun onMessage(webSocket: WebSocket, text: String) {
            val message = JSONTokener(text).nextValue() as? JSONObject ?: return
            streams[message.optString("streamId")]?.trySend(message)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
            end(if (response != null && response.code != 101) refusal(response.code, response.body?.string().orEmpty()) else t)

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            end(IOException("The Mac closed the connection"))
        }
    })

    private fun end(cause: Throwable) {
        if (ended == null) ended = cause
        for (stream in streams.values) stream.close(ended)
    }

    /** Fails when the socket does, and with a [Refusal] when DSH refuses. */
    fun stream(endpoint: String, vararg args: Pair<String, Any?>): Flow<JSONObject> = flow {
        val id = UUID.randomUUID().toString()
        val arrived = Channel<JSONObject>(Channel.UNLIMITED)
        streams[id] = arrived
        ended?.let { throw it }
        socket.send(json("type" to "open", "streamId" to id, "endpoint" to endpoint, "payload" to json("args" to json(*args))).toString())
        var isOver = false
        try {
            for (message in arrived) when (message.getString("type")) {
                "item" -> emit(message.getJSONObject("value"))
                "end" -> { isOver = true; return@flow }
                "error" -> {
                    isOver = true
                    val error = message.getJSONObject("error")
                    throw Refusal(error.optString("code"), error.optString("message"))
                }
            }
        } finally {
            streams.remove(id)
            if (!isOver) socket.send(json("type" to "cancel", "streamId" to id).toString())
        }
    }

    fun close() {
        socket.close(1000, null)
        end(IOException("Closed"))
    }
}
