package com.kozu.dshremote

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import android.view.TextureView
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

private const val WIDTH = 1280
private const val HEIGHT = 720

/** The camera's picture. `found` gets the first code of a Mac that is in it. The permission is there already. */
@Composable
fun Scanner(modifier: Modifier, failed: (String) -> Unit, found: (String) -> Unit) = AndroidView({ context -> ScannerView(context, failed, found) }, modifier)

@SuppressLint("ViewConstructor")
private class ScannerView(context: Context, private val failed: (String) -> Unit, private val found: (String) -> Unit) : TextureView(context), TextureView.SurfaceTextureListener {
    private val thread = HandlerThread("scanner").apply { start() }
    private val handler = Handler(thread.looper)
    private val reader = ImageReader.newInstance(WIDTH, HEIGHT, ImageFormat.YUV_420_888, 2)
    private var camera: CameraDevice? = null
    private var isOver = false

    init {
        surfaceTextureListener = this
        reader.setOnImageAvailableListener({ from -> from.acquireLatestImage()?.use(::look) }, handler)
    }

    private fun look(image: Image) {
        val plane = image.planes[0]
        val bytes = ByteArray(plane.buffer.remaining()).also { plane.buffer.get(it) }
        // The last row may be shorter than the others.
        val full = bytes.copyOf(plane.rowStride * image.height)
        val text = read(PlanarYUVLuminanceSource(full, plane.rowStride, image.height, 0, 0, image.width, image.height, false)) ?: return
        if (Invitation.parse(text) != null) end { found(text) }
    }

    private fun end(then: () -> Unit) {
        post {
            if (!isOver) {
                isOver = true
                then()
            }
        }
    }

    private fun fail() = end { failed("The camera cannot be used. Paste the code instead.") }

    @SuppressLint("MissingPermission")
    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, width: Int, height: Int) {
        fit()
        texture.setDefaultBufferSize(WIDTH, HEIGHT)
        val manager = context.getSystemService(CameraManager::class.java)
        try {
            val id = manager.cameraIdList.run { firstOrNull { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK } ?: first() }
            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    camera = device
                    if (isOver) return device.close()
                    runCatching { show(device, Surface(texture)) }.onFailure { fail() }
                }
                override fun onDisconnected(device: CameraDevice) {
                    device.close()
                    fail()
                }
                override fun onError(device: CameraDevice, error: Int) {
                    device.close()
                    fail()
                }
            }, handler)
        } catch (_: Exception) {
            // There is none, or something else has it.
            fail()
        }
    }

    private fun show(device: CameraDevice, preview: Surface) {
        val request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
            addTarget(preview)
            addTarget(reader.surface)
            set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
        }.build()
        device.createCaptureSession(SessionConfiguration(SessionConfiguration.SESSION_REGULAR, listOf(OutputConfiguration(preview), OutputConfiguration(reader.surface)), { handler.post(it) }, object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(session: CameraCaptureSession) {
                runCatching { session.setRepeatingRequest(request, null, handler) }
            }
            override fun onConfigureFailed(session: CameraCaptureSession) = fail()
        }))
    }

    /** Fill the view with the picture, upright and not stretched. */
    private fun fit() {
        if (width == 0 || height == 0) return
        val quarter = display?.rotation ?: Surface.ROTATION_0
        val isSideways = quarter == Surface.ROTATION_90 || quarter == Surface.ROTATION_270
        val view = RectF(0f, 0f, width.toFloat(), height.toFloat())
        val matrix = Matrix()
        // Android has turned the picture for an upright phone, and stretched it to the view.
        val (across, down) = HEIGHT.toFloat() to WIDTH.toFloat()
        if (isSideways) {
            val picture = RectF(0f, 0f, across, down).apply { offset(view.centerX() - centerX(), view.centerY() - centerY()) }
            matrix.setRectToRect(view, picture, Matrix.ScaleToFit.FILL)
            val scale = maxOf(width / down, height / across)
            matrix.postScale(scale, scale, view.centerX(), view.centerY())
            matrix.postRotate(90f * (quarter - 2), view.centerX(), view.centerY())
        } else {
            val scale = maxOf(width / across, height / down)
            matrix.setScale(across * scale / width, down * scale / height, view.centerX(), view.centerY())
            if (quarter == Surface.ROTATION_180) matrix.postRotate(180f, view.centerX(), view.centerY())
        }
        setTransform(matrix)
    }

    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, width: Int, height: Int) = fit()

    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
        isOver = true
        handler.post {
            camera?.close()
            reader.close()
            thread.quitSafely()
        }
        return true
    }

    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) = Unit
}

/** The text of the QR code in a picture. */
internal fun read(picture: LuminanceSource): String? = try {
    QRCodeReader().decode(BinaryBitmap(HybridBinarizer(picture)), mapOf(DecodeHintType.TRY_HARDER to true)).text
} catch (_: ReaderException) {
    null
}
