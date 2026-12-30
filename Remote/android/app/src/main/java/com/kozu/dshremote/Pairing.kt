package com.kozu.dshremote

import android.content.Context
import android.os.Build
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.core.content.edit
import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager

/** Where the Mac is, and the certificate it has to show. */
data class Home(val address: String, val fingerprint: String, val name: String)

/** What the code on the Mac says. It works once. */
data class Invitation(val address: String, val fingerprint: String, val secret: String) {
    companion object {
        private val CODE = Regex("dshp1-([A-Za-z0-9_-]+)")
        private val ADDRESS = Regex("[0-9.]+:[0-9]{1,5}")
        private val FINGERPRINT = Regex("[0-9a-f]{64}")

        /** Null for anything that is not such a code. */
        fun parse(text: String): Invitation? = runCatching {
            val said = JSONObject(String(Base64.getUrlDecoder().decode(CODE.find(text)!!.groupValues[1])))
            val address = said.getJSONArray("a").getString(0)
            val fingerprint = said.getString("f")
            require(ADDRESS.matches(address) && FINGERPRINT.matches(fingerprint))
            Invitation(address, fingerprint, said.getString("s"))
        }.getOrNull()
    }
}

/** The computer this phone is paired with. Only its address and its public fingerprint are stored, the key is in [Identity]. */
class HomeStore(context: Context) {
    private val stored = context.getSharedPreferences("home", Context.MODE_PRIVATE)

    var home: Home?
        get() = stored.getString("address", null)?.let { Home(it, stored.getString("fingerprint", "")!!, stored.getString("name", "")!!) }
        set(value) = stored.edit(commit = true) {
            clear()
            if (value != null) putString("address", value.address).putString("fingerprint", value.fingerprint).putString("name", value.name)
        }

    private val written = context.getSharedPreferences("drafts", Context.MODE_PRIVATE)

    /** What was written but not sent, by thread. */
    var drafts: Map<String, String>
        get() = written.all.mapValues { it.value.toString() }
        set(value) = written.edit {
            clear()
            for ((thread, text) in value) putString(thread, text)
        }
}

/** What this phone calls itself on the Mac. */
fun phoneName(context: Context): String =
    Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: Build.MODEL

/** This phone's key. It is made in Android's key store and cannot leave it. */
object Identity {
    private const val STORE = "AndroidKeyStore"
    private const val ALIAS = "phone"

    /** Each pairing has a key of its own. */
    fun renew() {
        forget()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).run {
            initialize(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    // TLS signs a digest that it made itself.
                    .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256)
                    .build(),
            )
            generateKeyPair()
        }
    }

    fun forget() = store().deleteEntry(ALIAS)

    private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

    /** TLS that shows this phone's key and accepts only the certificate with that fingerprint. */
    fun sockets(fingerprint: String): Pair<SSLSocketFactory, X509TrustManager> {
        val trust = Pinned(fingerprint)
        val context = SSLContext.getInstance("TLSv1.3")
        context.init(arrayOf(Own(store())), arrayOf(trust), null)
        return context.socketFactory to trust
    }

    private class Own(private val store: KeyStore) : X509ExtendedKeyManager() {
        override fun chooseClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, socket: java.net.Socket?) = ALIAS
        override fun chooseEngineClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, engine: javax.net.ssl.SSLEngine?) = ALIAS
        override fun getClientAliases(type: String?, issuers: Array<out Principal>?) = arrayOf(ALIAS)
        override fun getCertificateChain(alias: String?) = arrayOf(store.getCertificate(ALIAS) as X509Certificate)
        override fun getPrivateKey(alias: String?) = store.getKey(ALIAS, null) as PrivateKey
        override fun getServerAliases(type: String?, issuers: Array<out Principal>?): Array<String>? = null
        override fun chooseServerAlias(type: String?, issuers: Array<out Principal>?, socket: java.net.Socket?): String? = null
    }
}

/** Stricter than the public authorities: exactly one certificate is right, the one that the code named. */
internal class Pinned(private val fingerprint: String) : X509TrustManager {
    override fun checkServerTrusted(chain: Array<out X509Certificate>, type: String?) {
        val shown = MessageDigest.getInstance("SHA-256").digest(chain[0].encoded).joinToString("") { "%02x".format(it) }
        if (shown != fingerprint) throw CertificateException("This is not the computer that this phone was paired with")
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>, type: String?) = throw CertificateException("This phone is not a server")

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}
