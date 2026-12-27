/** How Grok image and video results look in a conversation. */
import { useEffect, useState, type ReactNode } from 'react'
import { DisclosureRow, IconSparkleRegular, InspectButton, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import './media.css'
import { en, zh, type Translate } from './words.ts'

const NS = 'quotaMedia'
/** The names lib/media.js can offer its tools by. */
const TOOLS = ['image_generate', 'quota_image_generate', 'video_generate', 'quota_video_generate']

/** The parts of DSH's client context used here. */
interface Context {
  locale: { register: (ns: string, language: string, words: object) => () => void }
  slots: {
    inject: (slot: string, register: () => () => void) => () => void
    register: (entry: object, component: unknown) => () => void
  }
  effect: (run: () => () => void, label: string) => void
}

export function applyMedia(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, 'en', en), 'dsh-quota: English words of images and videos')
  ctx.effect(() => ctx.locale.register(NS, 'zh', zh), 'dsh-quota: Chinese words of images and videos')
  for (const key of TOOLS) {
    ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => {
      try {
        return ctx.slots.register({ name: 'tool.call.toolview', key, locale: NS, inject: () => ({}) }, MediaRow)
      } catch {
        // Another plugin shows a tool of this name. Then ours goes by the other one.
        return () => {}
      }
    }), `dsh-quota: ${key} row`)
  }
}

/** What lib/media.js keeps with a result. */
interface Made { name: string; type: string; bytes: number; width?: number; height?: number }

/** A call as DSH hands it to a tool row: being written, running, or settled (`kind` is there). */
interface Block {
  args?: unknown
  argsRaw?: string
  kind?: string
  call?: { argsRaw: string }
  content?: { type: string; text?: string }[]
  isError?: boolean
  error?: { code: string }
  meta?: unknown
}

type RenderSlot = (name: string, props: object, options: { fallback: ReactNode }) => ReactNode

interface RowProps {
  toolName: string
  phase: 'preparing' | 'start' | 'result'
  block: Block
  inspect?: () => void
  useDisclosure?: () => { expanded: boolean; toggle: () => void }
  renderFactorySlot: RenderSlot
  t: Translate
}

function MediaRow(props: RowProps) {
  return props.phase === 'preparing' ? <Row {...props} expanded={false} toggle={() => {}} /> : <StartedRow {...props} />
}

function StartedRow(props: RowProps) {
  return <Row {...props} {...props.useDisclosure!()} />
}

function Row({ toolName, phase, block, inspect, renderFactorySlot, t, expanded, toggle }: RowProps & { expanded: boolean; toggle: () => void }) {
  const settled = block.kind !== undefined
  const state = !settled ? 'running' : block.error?.code === 'interrupted' ? 'stopped' : block.isError ? 'error' : 'ok'
  const input = (settled ? block.call?.argsRaw : block.argsRaw) ?? ''
  const output = (block.content ?? []).map(item => item.text ?? '').join('\n')
  const args = (typeof block.args === 'object' && block.args !== null ? block.args : {}) as Record<string, unknown>
  const prompt = typeof args.prompt === 'string' ? args.prompt : ''
  const summary = state === 'stopped' ? t('stopped') : state === 'error' ? output.replace(/^Error: /, '').split('\n')[0] || t('failed') : prompt
  const expandable = phase !== 'preparing' && input + output !== ''
  return (
    <div className="kq-media" data-inspect-scope data-tool={toolName} data-state={state}>
      {state === 'running' && <span className="kq-media-hidden">{t('running')}</span>}
      <DisclosureRow
        icon={<IconSparkleRegular size={14} />}
        title={t(toolName.endsWith('video_generate') ? 'video' : 'image')}
        running={state === 'running'}
        open={expanded && expandable}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={toggle}
        collapsedContent={summary !== '' && (
          <>
            <span className="kq-media-sep" data-shimmer-decoration aria-hidden />
            <span className="kq-media-summary" data-state={state}><TextShimmer>{summary}</TextShimmer></span>
          </>
        )}
      >
        {expanded && expandable && (
          <>
            <div className="kq-media-io">
              {input !== '' && <div><span>{t('input')}</span><span>{indented(input)}</span></div>}
              {output !== '' && <div><span>{t('output')}</span><span data-error={state === 'error' || undefined}>{output}</span></div>}
            </div>
            {inspect !== undefined && <InspectButton label={t('inspect')} onClick={inspect} />}
          </>
        )}
      </DisclosureRow>
      {state === 'ok' && isMade(block.meta) && (
        <div className="kq-media-result">
          <Media made={block.meta} prompt={prompt} shape={args.aspect_ratio} renderFactorySlot={renderFactorySlot} t={t} />
        </div>
      )}
    </div>
  )
}

/** Another plugin's tool can have one of our names, and then its result is not a file of ours. */
const isMade = (meta: unknown): meta is Made =>
  typeof meta === 'object' && meta !== null && 'name' in meta && /^(image|video)-\d{14}-[0-9a-f]{12}\.\w+$/.test(String(meta.name))

function indented(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2)
  } catch {
    return json
  }
}

function Media({ made, prompt, shape, renderFactorySlot, t }: {
  made: Made; prompt: string; shape: unknown; renderFactorySlot: RenderSlot; t: Translate
}) {
  const isVideo = made.type.startsWith('video/')
  const { file, retry, fail } = useFile(made.name)
  const [ratio, setRatio] = useState(() => isVideo ? ratioOf(shape) : (made.width ?? 1) / (made.height ?? 1))
  // DSH shows one image in a square of 240. A video needs room for its controls.
  const [width, height] = isVideo ? [480, 360] : [Math.min(240, made.width ?? 240), Math.min(240, made.height ?? 240)]
  const size = { aspectRatio: ratio, width: Math.min(width, height * ratio) }

  switch (file.state) {
    case 'loading': return <div className="kq-media-frame kq-media-wait" style={size} role="status">{t(isVideo ? 'loadingVideo' : 'loadingImage')}</div>
    case 'failed': return <button type="button" className="kq-media-retry" onClick={retry}>{t(isVideo ? 'retryVideo' : 'retryImage')}</button>
    case 'gone': return <p className="kq-media-gone">{t(isVideo ? 'goneVideo' : 'goneImage')}</p>
  }
  if (isVideo) {
    return (
      <video
        className="kq-media-frame" style={size} src={file.url} controls preload="auto" aria-label={prompt}
        onLoadedMetadata={({ currentTarget: { videoWidth, videoHeight } }) => { if (videoHeight > 0) setRatio(videoWidth / videoHeight) }}
        onError={fail}
      />
    )
  }
  const { name, type: mediaType, bytes, width: across = 1, height: down = 1 } = made
  const loadImage = Object.assign(async () => file.url, { peek: () => file.url })
  return renderFactorySlot('conversation.images.content', {
    images: [{ attachment: { attachmentId: name, name, mediaType, bytes, width: across, height: down }, label: prompt }], loadImage, align: 'start',
  }, { fallback: <img className="kq-media-frame" style={size} src={file.url} alt={prompt} /> })
}

/** The shape asked for, until the video itself tells. */
function ratioOf(shape: unknown): number {
  const [across, down] = String(shape).split(':').map(Number)
  return across > 0 && down > 0 ? across / down : 16 / 9
}

type File = { state: 'loading' | 'failed' | 'gone' } | { state: 'ready'; url: string }

/**
 * Brings a file here as a whole, so that a video can be moved through at once.
 * shortcut: it is held in memory, serve byte ranges when videos get much longer than 15 seconds.
 */
function useFile(name: string) {
  const [attempt, setAttempt] = useState(0)
  const [file, setFile] = useState<File>({ state: 'loading' })
  useEffect(() => {
    const stop = new AbortController()
    let url: string | undefined
    setFile({ state: 'loading' })
    const load = async (): Promise<File> => {
      const response = await fetch(new URL(`api/quota/media?name=${encodeURIComponent(name)}`, document.baseURI), { signal: stop.signal })
      if (response.status === 404) return { state: 'gone' }
      if (!response.ok) return { state: 'failed' }
      const blob = await response.blob()
      stop.signal.throwIfAborted()
      return { state: 'ready', url: url = URL.createObjectURL(blob) }
    }
    load().catch((): File => ({ state: 'failed' })).then((next) => { if (!stop.signal.aborted) setFile(next) })
    return () => {
      stop.abort()
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [name, attempt])
  return { file, retry: () => { setAttempt(attempt + 1) }, fail: () => { setFile({ state: 'failed' }) } }
}
