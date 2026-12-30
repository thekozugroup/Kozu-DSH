package com.kozu.dshremote

import android.content.ContentResolver
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.UUID

/** Something to send with a message. A picture is sent in the message itself, any other file is uploaded before it. */
class Attachment(val name: String, val preview: ImageBitmap?, val jpeg: ByteArray?, val file: File?) {
    val id: String = UUID.randomUUID().toString()

    fun discard() {
        file?.parentFile?.deleteRecursively()
    }
}

/** Models look at pictures in about this size, and a phone network carries it quickly. */
private const val LONGEST_SIDE = 2048
private const val PREVIEW_SIDE = 256
private const val QUALITY = 88
// shortcut: DSH ends an upload after 5 minutes, which is enough for this at 1.4 Mbit/s; send in parts when larger files matter.
private const val FILE_LIMIT = 50L * 1024 * 1024

private fun folder(context: Context) = File(context.cacheDir, "attachments")

/** Files that were never sent. A new one may be the photo that the camera app takes while Android has ended this app. */
fun clearAttachments(context: Context) {
    val yesterday = System.currentTimeMillis() - 24 * 60 * 60 * 1000
    folder(context).listFiles()?.filter { it.lastModified() < yesterday }?.forEach { it.deleteRecursively() }
}

/** A place for the camera app to put a photo. */
fun photoFile(context: Context): File = File(folder(context), UUID.randomUUID().toString()).apply { mkdirs() }.resolve("photo.jpg")

/** Read it now: the right to a shared file ends with the app that shared it. */
suspend fun attach(context: Context, uri: Uri): Attachment = withContext(Dispatchers.IO) {
    // Another app may share an address, and this app must not read its own files for it.
    if (uri.scheme != ContentResolver.SCHEME_CONTENT) throw IOException("This file cannot be read")
    val resolver = context.contentResolver
    val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
        ?.substringAfterLast('/')?.filterNot { it.isISOControl() }?.takeIf { it.isNotBlank() && it != "." && it != ".." } ?: "file"
    if (resolver.getType(uri)?.startsWith("image/") == true) {
        // What Android cannot decode is sent as it is.
        runCatching { picture(ImageDecoder.createSource(resolver, uri), name) }.getOrNull()?.let { return@withContext it }
    }
    val copy = File(folder(context), UUID.randomUUID().toString()).apply { mkdirs() }.resolve(name.takeLast(120))
    try {
        val input = resolver.openInputStream(uri) ?: throw IOException("$name cannot be read")
        input.use { from ->
            copy.outputStream().use { to ->
                val buffer = ByteArray(1 shl 16)
                var total = 0L
                while (true) {
                    val read = from.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > FILE_LIMIT) throw Refusal("app/too-large", "$name is larger than ${FILE_LIMIT / 1024 / 1024} MB")
                    to.write(buffer, 0, read)
                }
            }
        }
    } catch (error: Exception) {
        copy.parentFile?.deleteRecursively()
        throw error
    }
    Attachment(name, null, null, copy)
}

private fun picture(source: ImageDecoder.Source, name: String): Attachment {
    val bitmap = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        val longest = maxOf(info.size.width, info.size.height)
        if (longest > LONGEST_SIDE) {
            decoder.setTargetSize((info.size.width.toLong() * LONGEST_SIDE / longest).toInt().coerceAtLeast(1), (info.size.height.toLong() * LONGEST_SIDE / longest).toInt().coerceAtLeast(1))
        }
        // JPEG has no transparency, and would show black instead.
        decoder.setPostProcessor { canvas ->
            canvas.drawColor(Color.WHITE, android.graphics.BlendMode.DST_OVER)
            android.graphics.PixelFormat.OPAQUE
        }
    }
    val bytes = ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, QUALITY, it) }.toByteArray()
    val scale = (PREVIEW_SIDE.toFloat() / maxOf(bitmap.width, bitmap.height)).coerceAtMost(1f)
    val preview = Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt().coerceAtLeast(1), (bitmap.height * scale).toInt().coerceAtLeast(1), true)
    return Attachment("${name.substringBeforeLast('.')}.jpg", preview.asImageBitmap(), bytes, null)
}

/** A picture of a thread, no larger than a phone can show. */
fun decode(bytes: ByteArray): ImageBitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))) { decoder, info, _ ->
    val longest = maxOf(info.size.width, info.size.height)
    if (longest > LONGEST_SIDE) decoder.setTargetSampleSize((longest + LONGEST_SIDE - 1) / LONGEST_SIDE)
}.asImageBitmap()
