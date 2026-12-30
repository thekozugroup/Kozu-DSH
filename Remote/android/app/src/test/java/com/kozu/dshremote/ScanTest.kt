package com.kozu.dshremote

import com.google.zxing.BarcodeFormat
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ScanTest {
    @Test
    fun `reads a code as long as those of a Mac`() {
        val text = "dshp1-" + "aZ09_-".repeat(30)
        val side = 720
        val code = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, side, side)
        val pixels = IntArray(side * side) { if (code[it % side, it / side]) 0xFF000000.toInt() else 0xFFFFFFFF.toInt() }
        assertEquals(text, read(RGBLuminanceSource(side, side, pixels)))
        assertNull(read(RGBLuminanceSource(side, side, IntArray(side * side) { 0xFFFFFFFF.toInt() })))
    }
}
