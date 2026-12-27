/** The image and video rows with DSH's own primitives, in a headless Chrome. Needs both apps, and `npm run build` first. */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { buildPage, inPage, missing } from './client-harness.js'

const skip = missing !== undefined && `${missing} is missing`
let page
before(() => { if (!skip) page = buildPage() })
after(() => { page?.remove() })

test('shows what was made, and says when it cannot', { skip }, async () => {
  /* global require */
  const seen = await inPage(page.folder, async (h) => {
    const React = require('react')
    const made = (id, type = 'image/jpeg') => ({ name: `${type.split('/')[0]}-20260101000000-00000000000${id}.${type === 'video/mp4' ? 'mp4' : 'jpg'}`, type, bytes: 1, width: 1600, height: 900 })
    const asked = []
    let broken = true
    window.fetch = async (url) => {
      const name = new URL(url).searchParams.get('name')
      asked.push(new URL(url).pathname.endsWith('/api/quota/media') && name)
      if (name.includes('2.')) return new Response(null, { status: 404 })
      if (name.includes('3.') && broken) return new Response(null, { status: 500 })
      // Not a real Response: its blob comes from another process, and the page's virtual time does not wait for that.
      return { status: 200, ok: true, blob: async () => new Blob(['bytes']) }
    }
    const gallery = (name, { images: [{ attachment, label }], loadImage }) =>
      React.createElement('i', { title: label, className: name.replaceAll('.', '-'), 'data-size': `${attachment.width}x${attachment.height}`, 'data-url': loadImage.peek().slice(0, 5) })
    const row = (toolName, block, phase = 'result') => React.createElement('section', { key: toolName + block.args.prompt }, React.createElement(h.slots['tool.call.toolview'].component, {
      toolName, phase, block: { argsRaw: JSON.stringify(block.args), ...phase === 'result' && { kind: 'tool-result', call: { argsRaw: JSON.stringify(block.args) } }, ...block },
      useDisclosure: () => { const [expanded, set] = React.useState(false); return { expanded, toggle: () => set(!expanded) } }, renderFactorySlot: gallery, t: key => key,
    }))
    const root = document.body.appendChild(document.createElement('div'))
    require('react-dom/client').createRoot(root).render([
      row('image_generate', { args: { prompt: 'fox' }, meta: made(1) }),
      row('quota_video_generate', { args: { prompt: 'waves', aspect_ratio: '9:16' }, meta: made(1, 'video/mp4') }),
      row('image_generate', { args: { prompt: 'gone' }, meta: made(2) }),
      row('image_generate', { args: { prompt: 'again' }, meta: made(3) }),
      row('image_generate', { args: { prompt: 'other plugin' }, meta: { ...made(4), name: '../../secret.jpg' } }),
      row('image_generate', { args: { prompt: 'no quota' }, isError: true, content: [{ type: 'text', text: 'Error: The Grok quota is used up.' }] }),
      row('image_generate', { args: { prompt: 'half' }, isError: true, error: { code: 'interrupted' } }),
      row('video_generate', { args: { prompt: 'busy' } }, 'start'),
    ])
    // These bytes are no video. The player must find out when the test says so.
    root.addEventListener('error', (event) => { if (event.isTrusted) event.stopPropagation() }, true)
    await h.wait(200)
    const video = root.querySelector('video')
    const player = [video.getAttribute('aria-label'), video.controls, video.autoplay, video.src.slice(0, 5)]
    video.dispatchEvent(new Event('error'))
    await h.wait(200)
    const rows = () => [...root.children].map(section => [section.firstChild.dataset.state, h.text(section)])
    const image = root.querySelector('i')
    const before = rows()
    broken = false
    await h.press('retryImage', root)
    return { player, image: [image.title, image.className, image.dataset.size, image.dataset.url], before, after: root.querySelectorAll('i').length, asked }
  })
  assert.deepEqual(seen.player, ['waves', true, false, 'blob:'])
  assert.deepEqual(seen.image, ['fox', 'conversation-images-content', '1600x900', 'blob:'])
  assert.deepEqual(seen.before.map(([state, words]) => `${state}: ${words}`), [
    'ok: image fox',
    'ok: video waves retryVideo',
    'ok: image gone goneImage',
    'ok: image again retryImage',
    'ok: image other plugin',
    'error: image The Grok quota is used up.',
    'stopped: image stopped',
    'running: running video busy',
  ])
  assert.equal(seen.after, 2)
  assert.equal(seen.asked.some(name => name === false || name.includes('secret')), false)
})
