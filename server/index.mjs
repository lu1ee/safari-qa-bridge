import { pathToFileURL } from 'node:url'
import { startBridge, tools } from './bridge.mjs'

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

export function serve(bridge, input = process.stdin, output = process.stdout) {
  const respond = (id, body) => output.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n')
  const error = (id, code, message) => respond(id, { error: { code, message } })

  async function dispatch(line) {
    let request
    try { request = JSON.parse(line) } catch { return error(null, -32700, 'Parse error') }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string')
      return error(null, -32600, 'Invalid Request')
    const { id, method, params } = request
    if (id === undefined) return
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return error(null, -32600, 'Invalid id')
    try {
      let result
      switch (method) {
        case 'initialize':
          result = {
            protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'safari-qa-bridge', version: '0.6.0' },
          }
          break
        case 'ping': result = {}; break
        case 'tools/list': result = { tools }; break
        case 'tools/call':
          if (typeof params?.name !== 'string') return error(id, -32602, 'Invalid params')
          result = await bridge.call(params.name, params.arguments)
          break
        default: return error(id, -32601, 'Method not found')
      }
      respond(id, { result })
    } catch { error(id, -32603, 'Internal error') }
  }

  let line = ''
  input.setEncoding('utf8')
  input.on('data', chunk => {
    const parts = chunk.split('\n')
    for (let i = 0; i < parts.length; i++) {
      if (line !== null) line = line.length + parts[i].length > 65536 ? null : line + parts[i]
      if (i === parts.length - 1) break
      if (line === null) error(null, -32600, 'Request too large')
      else if (line.trim()) void dispatch(line)
      line = ''
    }
  })
  input.once('end', bridge.close)
  input.once('error', bridge.close)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const bridge = await startBridge()
    serve(bridge)
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => { bridge.close(); process.exit() })
    }
  } catch {
    console.error('Safari QA startup failed. Check port 47831 and ~/.safari-qa permissions (0700).')
    process.exitCode = 1
  }
}
