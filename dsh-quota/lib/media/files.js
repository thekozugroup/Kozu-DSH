// @ts-check
/** The images and videos Quota made: checked, saved for the owner alone, and handed to the page. */
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'

/** @type {Record<string, string>} */
const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4' }
/** The names made here, and the only ones the page can ask for. */
const NAME = /^(?:image|video)-\d{14}-[0-9a-f]{12}\.(jpg|png|webp|mp4)$/

/**
 * Tells an image by its bytes.
 * @param {Buffer} bytes
 * @returns {{ type: string, width: number, height: number } | null}
 */
export function imageInfo(bytes) {
  try {
    const size = pngSize(bytes) ?? jpegSize(bytes) ?? webpSize(bytes)
    return size !== null && size.width > 0 && size.height > 0 ? size : null
  } catch (error) {
    // It ends before its size does.
    if (error instanceof RangeError) return null
    throw error
  }
}

/** @param {Buffer} bytes */
function pngSize(bytes) {
  if (bytes.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n') return null
  return { type: TYPES.png, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

/** @param {Buffer} bytes */
function jpegSize(bytes) {
  if (bytes.readUIntBE(0, 3) !== 0xffd8ff) return null
  for (let at = 2; bytes.readUInt8(at) === 0xff; at += 2 + bytes.readUInt16BE(at + 2)) {
    // A marker may be padded with more 0xff.
    while (bytes.readUInt8(at + 1) === 0xff) at++
    const marker = bytes.readUInt8(at + 1)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { type: TYPES.jpg, width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) }
    }
  }
  return null
}

/** @param {Buffer} bytes */
function webpSize(bytes) {
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') return null
  switch (bytes.toString('latin1', 12, 16)) {
    case 'VP8X': return { type: TYPES.webp, width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 }
    case 'VP8 ': return { type: TYPES.webp, width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    case 'VP8L': {
      const bits = bytes.readUInt32LE(21)
      return { type: TYPES.webp, width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    default: return null
  }
}

/** @param {Buffer} bytes */
export const isVideo = bytes => bytes.toString('latin1', 4, 8) === 'ftyp'

/** @param {string} dataDir */
export function library(dataDir) {
  const folder = join(dataDir, 'media')

  /** @param {'image' | 'video'} kind @param {string} type @param {Buffer} bytes */
  async function save(kind, type, bytes) {
    const extension = Object.keys(TYPES).find(key => TYPES[key] === type)
    const time = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
    const name = `${kind}-${time}-${randomBytes(6).toString('hex')}.${extension}`
    const path = join(folder, name)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    try {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      await rm(path, { force: true })
      throw error
    }
    return { name, path }
  }

  /** Answers the page. DSH lets only the owner through. @param {Request} request */
  async function serve(request) {
    const name = new URL(request.url).searchParams.get('name') ?? ''
    const extension = NAME.exec(name)?.[1]
    if (extension === undefined) return new Response(null, { status: 404 })
    const file = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null)
    if (file === null) return new Response(null, { status: 404 })
    if (!(await file.stat()).isFile()) {
      await file.close()
      return new Response(null, { status: 404 })
    }
    return new Response(/** @type {any} */ (Readable.toWeb(file.createReadStream())), {
      headers: {
        'content-type': TYPES[extension],
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
        'cache-control': 'private, no-store',
      },
    })
  }

  return { save, serve }
}
