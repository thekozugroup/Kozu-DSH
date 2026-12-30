import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Phones } from '../lib/phones.js'

function desk() {
  const handlers = {}
  const disposed = []
  let provider
  const ctx = {
    on: (event, handler) => { handlers[event] = handler },
    'connection:authentication': { register: (added) => { provider = added } },
    connection: {
      admit: request => ({ peer: provider.authenticate(request) ?? { principal: { kind: 'owner' } } }),
      createPeer: options => ({ ...options, dispose: async () => { disposed.push(options) } }),
    },
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
  }
  const phones = new Phones(ctx)
  const signed = (id, url) => ({ url, headers: { cookie: `dsh-remote-phone=${phones.host.secret}.${id}` } })
  const ask = async (request) => {
    let status = 200
    await handlers['connection/request'](request, { writeHead: (code) => { status = code }, end() {} }, async () => {})
    return status
  }
  return { phones, disposed, signed, ask, authenticate: request => provider.authenticate(request) }
}

test('only the connection service can sign a phone in', () => {
  const { phones, authenticate, signed } = desk()
  assert.equal(phones.host.address, '127.0.0.1:3080')
  assert.equal(authenticate(signed('a', '/')).principal.kind, 'owner')
  assert.equal(authenticate(signed('a', '/')), authenticate(signed('a', '/')), 'a phone is one peer')
  for (const cookie of [undefined, '', 'dsh-remote-phone=.a', `dsh-remote-phone=${'0'.repeat(64)}.a`, `x=1; dsh-remote-phone=${phones.host.secret}.a`]) {
    assert.equal(authenticate({ headers: { cookie } }), undefined)
  }
})

test('a phone uses only what is listed, and a window everything', async () => {
  const { phones, signed, ask, authenticate } = desk()
  assert.equal(await ask(signed('a', '/api/session/list')), 200)
  assert.equal(await ask(signed('a', '/api/session/uploadFileBinary?sessionId=1')), 200)
  for (const path of ['/api/settings/describe', '/api/file?path=/etc/hosts', '/api/credentials/set', '/api/session.export', '/api//api/session/list', '/api/session/list/']) {
    assert.equal(await ask(signed('a', path)), 403, path)
  }
  assert.equal(await ask({ url: '/api/settings/describe', headers: {} }), 200)
  phones.check(authenticate(signed('a', '/')), 'session/follow')
  assert.throws(() => { phones.check(authenticate(signed('a', '/')), 'terminal/attach') }, { code: 'dshRemote/forbidden' })
  phones.check({ principal: { kind: 'owner' } }, 'terminal/attach')
})

test('what a forgotten phone has open ends', () => {
  const { phones, disposed, signed, authenticate } = desk()
  const first = authenticate(signed('a', '/'))
  phones.update({ phones: [{ id: 'a' }] })
  assert.equal(disposed.length, 0)
  phones.update({ phones: [] })
  assert.equal(disposed.length, 1)
  assert.notEqual(authenticate(signed('a', '/')), first)
})
