// @ts-check
import { execFile } from 'node:child_process'

/**
 * Let macOS draw a QR code, one pixel for each of its squares. The text goes
 * to standard input, so other people's `ps` does not show it.
 * @param {string} text
 * @returns {Promise<string>} a PNG as a data URL.
 */
export function qr(text) {
  return new Promise((resolve, reject) => {
    const drawing = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-'], { timeout: 10_000 }, (error, said) => {
      if (error) reject(error)
      else resolve(`data:image/png;base64,${said.trim()}`)
    })
    drawing.stdin?.on('error', () => {}).end(`
      ObjC.import('AppKit'); ObjC.import('CoreImage')
      const filter = $.CIFilter.filterWithName('CIQRCodeGenerator')
      filter.setValueForKey($(${JSON.stringify(text)}).dataUsingEncoding($.NSUTF8StringEncoding), 'inputMessage')
      filter.setValueForKey('L', 'inputCorrectionLevel')
      $.NSBitmapImageRep.alloc.initWithCIImage(filter.outputImage)
        .representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).base64EncodedStringWithOptions(0).js`)
  })
}
