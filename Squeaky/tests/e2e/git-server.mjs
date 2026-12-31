/** A Git server over HTTP for the repositories in one folder. Anyone may push. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 */
export async function serveGit(root, env) {
  /** Refuse everyone, as a server does whose login has expired. */
  let locked = false
  const server = createServer((request, response) => {
    if (locked) return response.writeHead(401, { 'www-authenticate': 'Basic realm="lab"' }).end()
    const { pathname, search } = new URL(request.url, 'http://localhost')
    const child = spawn('git', ['http-backend'], { env: {
      ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: pathname, QUERY_STRING: search.slice(1), REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
      GIT_PROTOCOL: request.headers['git-protocol'] ?? '', REMOTE_USER: 'alex', REMOTE_ADDR: '127.0.0.1',
    } })
    child.stdin.on('error', () => {})
    request.pipe(child.stdin)
    let head = Buffer.alloc(0)
    child.stdout.on('data', (chunk) => {
      if (response.headersSent) return void response.write(chunk)
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      let status = 200
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const [, name, value] = /^([^:]+): (.*)$/.exec(line)
        if (name === 'Status') status = Number.parseInt(value)
        else response.setHeader(name, value)
      }
      response.writeHead(status)
      response.write(head.subarray(end + 4))
    })
    child.on('close', () => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  const listen = async (port = 0) => {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    return server.address().port
  }
  const port = await listen()
  return {
    port,
    lock: (next) => { locked = next },
    /** As if the network was gone. */
    leave: async () => { server.closeAllConnections(); await new Promise((resolve) => { server.close(resolve) }) },
    back: () => listen(port),
  }
}
