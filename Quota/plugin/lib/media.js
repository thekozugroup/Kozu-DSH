// @ts-check
/** Grok image and video tools. */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { imageInfo, isVideo, library } from './media/files.js'
import { MediaError, xai } from './media/xai.js'

/** The page asks for a saved file here, as `?name=`. client/media knows this path too. */
const ROUTE = '/api/quota/media'
const MAX_SOURCES = 5
const MAX_SOURCE_BYTES = 20 * 1024 * 1024
const IMAGE_SHAPES = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '2:1', '1:2']
const VIDEO_SHAPES = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3']
const FILE = {
  path: { type: 'string', required: true }, name: { type: 'string', required: true },
  type: { type: 'string', required: true }, bytes: { type: 'integer', required: true },
}

/**
 * Offers `image_generate` and `video_generate` while a Grok account is connected.
 * @param {any} ctx
 * @param {Parameters<typeof xai>[0] & { dataDir: string }} options
 */
export function applyMedia(ctx, { engine, dataDir, ...options }) {
  const grok = xai({ engine, ...options })
  const files = library(dataDir)

  // Some DSH have no page to show anything on.
  ctx.inject(['connection'], (/** @type {any} */ scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: ROUTE, methods: ['GET'], requestBody: 'buffered', fetch: files.serve,
    }), 'dsh-quota: images and videos')
  })

  ctx.inject(['tools', 'fs', 'workingDirectory'], (/** @type {any} */ scope) => {
    const tools = [imageTool(scope, grok, files), videoTool(scope, grok, files)]
    scope.effect(() => {
      /** @type {(() => void)[]} */
      let offered = []
      const follow = () => {
        if (engine.hasAccount('grok') === offered.length > 0) return
        const withdraw = offered
        offered = withdraw.length > 0 ? [] : tools.map(tool => offer(scope, tool))
        for (const dispose of withdraw) dispose()
      }
      const stop = engine.onChange(follow)
      follow()
      return () => {
        stop()
        for (const dispose of offered) dispose()
      }
    }, 'dsh-quota: image and video tools')
  })
}

/** Another plugin may own the name: then the tool goes by `quota_…`. client/media knows both. @param {any} ctx @param {any} tool @returns {() => void} */
function offer(ctx, tool) {
  try {
    return ctx.tools.register(tool)
  } catch {
    try {
      return ctx.tools.register({ ...tool, name: `quota_${tool.name}` })
    } catch (error) {
      ctx.logger.warn(`Quota could not offer ${tool.name}: ${error instanceof Error ? error.message : error}`)
      return () => {}
    }
  }
}

/** @typedef {ReturnType<typeof xai>} Grok @typedef {ReturnType<typeof library>} Files */

/** @param {any} ctx @param {Grok} grok @param {Files} files */
const imageTool = (ctx, grok, files) => defineTool({
  name: 'image_generate',
  description: 'Generate one image from a prompt with the user’s Grok subscription, or edit images by giving their paths. '
    + 'Each call uses subscription quota. If a call fails, tell the user why instead of calling again.',
  parameters: {
    prompt: { type: 'string', required: true, description: 'What the image should show, or what to change in the given images.' },
    images: {
      type: 'array', items: { type: 'string' },
      description: `Paths of up to ${MAX_SOURCES} PNG, JPEG or WebP images to edit or combine.`,
    },
    aspect_ratio: { type: 'string', enum: IMAGE_SHAPES, description: 'Width to height. Grok chooses when omitted.' },
    quality: { type: 'string', enum: ['low', 'medium'], description: 'low is faster. Grok chooses when omitted.' },
  },
  output: {
    schema: {
      type: 'object', additionalProperties: false,
      properties: { ...FILE, width: { type: 'integer', required: true }, height: { type: 'integer', required: true } },
    },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => text(
      `Saved a ${value.width} × ${value.height} image to ${value.path}\n`
      + `To show it in your reply, write ![a short description](${encodeURI(value.path)}). To look at it yourself, read that path with read_image.`,
    ),
    presentationMeta: (/** @type {any} */ _args, /** @type {any} */ { path: _path, ...shown }) => shown,
  },
  isConcurrencySafe: () => true,
  presentCall: () => ({ card: 'generic', title: 'Generate an image' }),
  async execute(/** @type {any} */ args, /** @type {any} */ exec) {
    const prompt = promptOf(args)
    const paths = args.images ?? []
    if (paths.length > MAX_SOURCES) throw new Error(`Give at most ${MAX_SOURCES} images.`)
    const images = await sources(ctx, paths, exec)
    const bytes = await grok.image(prompt, { images, aspectRatio: args.aspect_ratio, quality: args.quality }, callOf(exec))
    const info = imageInfo(bytes)
    if (info === null) throw new MediaError('failed', 'xAI sent something that is not a PNG, JPEG or WebP image. Quota did not save it.')
    return { ...await files.save('image', info.type, bytes), ...info, bytes: bytes.length }
  },
})

/** @param {any} ctx @param {Grok} grok @param {Files} files */
const videoTool = (ctx, grok, files) => defineTool({
  name: 'video_generate',
  description: 'Generate one short video with sound from a prompt with the user’s Grok subscription, and wait for it: this can take minutes. '
    + 'Each call uses subscription quota. If a call fails with a job id, call again with job_id to fetch that video instead of making a new one.',
  parameters: {
    prompt: { type: 'string', required: true, description: 'What the video should show. With job_id, the prompt that video was made from.' },
    image: { type: 'string', description: 'Path of a PNG, JPEG or WebP image to use as the first frame.' },
    duration: { type: 'integer', description: 'Length in seconds, from 1 to 15. 8 when omitted.' },
    aspect_ratio: { type: 'string', enum: VIDEO_SHAPES, description: 'Width to height. An image given as first frame decides it instead.' },
    resolution: { type: 'string', enum: ['480p', '720p', '1080p'], description: '480p when omitted. More takes longer.' },
    job_id: { type: 'string', description: 'Fetch the video of an earlier call that stopped waiting. Nothing new is made.' },
  },
  output: {
    schema: {
      type: 'object', additionalProperties: false,
      properties: FILE,
    },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => text(
      `Saved the video to ${value.path}\nThe user can play it where this call is shown. To hand over the file, use the present tool if you have it, or give the path.`,
    ),
    presentationMeta: (/** @type {any} */ _args, /** @type {any} */ { path: _path, ...shown }) => shown,
  },
  isConcurrencySafe: () => true,
  presentCall: () => ({ card: 'generic', title: 'Generate a video' }),
  async execute(/** @type {any} */ args, /** @type {any} */ exec) {
    const prompt = promptOf(args)
    const { duration, job_id: job } = args
    if (duration !== undefined && (duration < 1 || duration > 15)) throw new Error('duration must be from 1 to 15 seconds.')
    const bytes = job === undefined
      ? await grok.video(prompt, {
          image: args.image === undefined ? undefined : (await sources(ctx, [args.image], exec))[0],
          duration, aspectRatio: args.aspect_ratio, resolution: args.resolution,
        }, callOf(exec))
      : await grok.collect(job, callOf(exec))
    if (!isVideo(bytes)) throw new MediaError('failed', 'xAI sent something that is not an MP4 video. Quota did not save it.')
    return { ...await files.save('video', 'video/mp4', bytes), type: 'video/mp4', bytes: bytes.length }
  },
})

/** @param {string} words */
const text = words => [{ type: 'text', text: words }]

/** @param {any} args */
function promptOf({ prompt }) {
  if (prompt.trim() === '') throw new Error('prompt must not be empty.')
  return prompt
}

/** @param {any} exec */
const callOf = exec => ({ session: exec.agent?.session.id, signal: exec.signal })

/** Reads images the way DSH's own file tools do, as data URLs. @param {any} ctx @param {string[]} paths @param {any} exec @returns {Promise<string[]>} */
async function sources(ctx, paths, { agent, signal }) {
  if (paths.length === 0) return []
  const cwd = agent === undefined ? undefined : await ctx.workingDirectory.ensure(agent, signal)
  const urls = []
  for (const path of paths) {
    const target = await ctx.fs.resolve(path, { cwd, signal })
    const info = await ctx.fs.stat(target, signal)
    if (info?.type !== 'file') throw new Error(`There is no file at ${target.displayPath}.`)
    const bytes = Buffer.from(await ctx.fs.readBytes(target, signal, MAX_SOURCE_BYTES))
    const image = imageInfo(bytes)
    if (image === null) throw new Error(`${target.displayPath} is not a PNG, JPEG or WebP image.`)
    urls.push(`data:${image.type};base64,${bytes.toString('base64')}`)
  }
  return urls
}
