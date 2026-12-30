/** A phone without the app: its key, and a door that speaks for it. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { promisify } from 'node:util'
import { Dsh } from './dsh.mjs'

export class Phone extends Dsh {
  /** @param {string} folder - for its key. */
  static async start(folder, code) {
    const [key, certificate] = ['key', 'certificate'].map(name => join(folder, `phone-${name}.pem`))
    await promisify(execFile)('/usr/bin/openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-days', '3650', '-subj', '/CN=phone', '-addext', 'basicConstraints=CA:FALSE', '-keyout', key, '-out', certificate,
    ])
    const { a: [address], f: fingerprint, s: secret } = JSON.parse(Buffer.from(code.slice(code.indexOf('-') + 1), 'base64url').toString())
    const [, host, port] = /^(.+):(\d+)$/.exec(address)
    const own = { key: await readFile(key), cert: await readFile(certificate) }
    // Everything that the test sends here arrives at the hub as from the phone.
    const door = createServer((local) => {
      const far = connect({ host, port: Number(port), ...own, ALPNProtocols: ['http/1.1'], rejectUnauthorized: false, minVersion: 'TLSv1.3' }, () => {
        const seen = createHash('sha256').update(far.getPeerX509Certificate().raw).digest()
        if (seen.toString('hex') !== fingerprint && seen.toString('base64url') !== fingerprint) return far.destroy(new Error('this is not the computer that showed the code'))
        local.pipe(far).pipe(local)
      })
      for (const [one, other] of [[local, far], [far, local]]) one.on('error', () => {}).on('close', () => { other.destroy() })
    }).listen(0, '127.0.0.1')
    await once(door, 'listening')
    const phone = new Phone(`http://127.0.0.1:${door.address().port}`, 'dsh-remote-phone=made-up')
    phone.address = { host, port: Number(port) }
    phone.door = door
    phone.pair = (offered = secret) => phone.fetch('/pair', { method: 'POST', body: JSON.stringify({ secret: offered, name: 'Pocket' }) })
    return phone
  }

  async close() {
    await super.close()
    this.door.close()
  }
}
