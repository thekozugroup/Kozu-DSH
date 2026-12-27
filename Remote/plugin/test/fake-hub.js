/**
 * Speaks the framing of `dsh-remote hub`, one byte at a time on the way out.
 * Each device request says what it wants to see:
 *
 *   echo    answers with what it was sent
 *   count   a stream of three items, then its end
 *   hang    a stream of one item that never ends
 *   break   a stream that the device leaves
 *   refuse  an answer that is an error
 *   store   an upload, answered with its size, confirming one frame every 5 ms
 *   crash   ends this program
 */
const head = (channel, kind, payload) => {
  const bytes = Buffer.alloc(9)
  bytes.writeUInt32BE(5 + payload.length, 0)
  bytes.writeUInt32BE(channel, 4)
  bytes.writeUInt8(kind.charCodeAt(0), 8)
  return bytes
}
const send = (channel, kind, payload = Buffer.alloc(0)) => {
  for (const byte of Buffer.concat([head(channel, kind, payload), payload])) process.stdout.write(Buffer.of(byte))
}
const tell = message => { send(0, 'c', Buffer.from(JSON.stringify(message))) }
const data = (channel, tag, value) => { send(channel, 'd', Buffer.concat([Buffer.from(tag), Buffer.from(value === undefined ? '' : JSON.stringify(value))])) }
const answer = (channel, body) => { data(channel, '', body) }

const info = { id: 'studio', name: 'Studio', host: { state: 'ready' }, hostGeneration: 1 }
const studio = { id: 'studio', online: true, info, addresses: [] }
const open = new Map()

function control(message) {
  if (message.op === 'pair') tell(message.code === 'good' ? { reply: message.id, ok: true, value: studio } : { reply: message.id, ok: false, error: { code: 'dshRemote/pairing-code', message: 'no' } })
  else if (message.op === 'forget') tell({ reply: message.id, ok: true, value: { told: true } })
  else if (message.op === 'invite') {
    tell({ ask: 7, device: 'studio', provider: 'mock' })
    tell({ event: 'invited', guest: { invitation: 1, name: 'Mini' } })
    tell({ event: 'invitationEnded', invitation: 1 })
  }
  else if (message.op === 'answer') tell({ event: 'device', device: { ...studio, info: { ...info, name: JSON.stringify(message) } } })
}

function received(channel, kind, payload) {
  if (kind === 'c') { control(JSON.parse(payload)); return }
  if (kind === 'o') { open.set(channel, { ...JSON.parse(payload).request, bytes: 0 }); return }
  const request = open.get(channel)
  if (request === undefined) return
  if (kind === 'x') { open.delete(channel); tell({ event: 'device', device: { ...studio, info: { ...info, name: `closed ${request.endpoint ?? request.op}` } } }); return }
  if (kind !== 'd') return
  if (request.op === 'fetch') {
    request.bytes += payload.length - 1
    setTimeout(() => { send(channel, 's') }, 5)
    if (String.fromCharCode(payload[0]) === 'z') { answer(channel, { ok: true, value: { status: 200, headers: [] } }); data(channel, 'i', request.bytes); data(channel, 'z') }
    return
  }
  switch (request.endpoint) {
    case 'echo': answer(channel, { ok: true, value: { result: { ok: true, value: JSON.parse(payload) }, attachments: [] } }); break
    case 'count': answer(channel, { ok: true, value: null }); for (const item of [1, 2, 3]) data(channel, 'i', item); data(channel, 'z'); break
    case 'hang': answer(channel, { ok: true, value: null }); data(channel, 'i', 1); break
    case 'break': answer(channel, { ok: true, value: null }); data(channel, 'i', 1); send(channel, 'x', Buffer.from(JSON.stringify({ code: 'dshRemote/offline', message: 'gone' }))); break
    case 'refuse': answer(channel, { ok: false, error: { code: 'dshRemote/forbidden', message: 'no' } }); break
    case 'crash': console.error('something is wrong'); process.exit(3)
  }
}

let waiting = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  waiting = Buffer.concat([waiting, chunk])
  while (waiting.length >= 9 && waiting.length >= 4 + waiting.readUInt32BE(0)) {
    const length = 4 + waiting.readUInt32BE(0)
    received(waiting.readUInt32BE(4), String.fromCharCode(waiting[8]), waiting.subarray(9, length))
    waiting = waiting.subarray(length)
  }
})
process.stdin.on('end', () => { process.exit(0) })
tell({ event: 'ready', version: '0', name: 'Laptop', mark: '0123456789ab', state: '/nowhere', devices: [studio] })
