// A tiny stand-in for `dsh --profile circle`: newline-delimited JSON-RPC on stdio.
import { createInterface } from 'node:readline'

let initializeCalls = 0
let nextServerId = 1
const waiting = new Map() // server request id -> original request id
const write = frame => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)

createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line)
  if (frame.method === undefined) {
    // Answer to one of our requests.
    const original = waiting.get(frame.id)
    waiting.delete(frame.id)
    if (original !== undefined) write({ id: original, result: { answered: frame.result } })
    return
  }
  switch (frame.method) {
    case 'initialize':
      initializeCalls += 1
      return write({ id: frame.id, result: { serverInfo: { name: 'fake', version: '1' }, pid: process.pid } })
    case 'stats':
      return write({ id: frame.id, result: { initializeCalls, pid: process.pid } })
    case 'echo':
      return write({ id: frame.id, result: frame.params })
    case 'ask': {
      const serverId = `q${nextServerId++}`
      waiting.set(serverId, frame.id)
      return write({ id: serverId, method: 'user-question/ask', params: { question: frame.params?.question } })
    }
    case 'notify-later':
      setTimeout(() => write({ method: 'tick', params: { n: frame.params?.n ?? 1 } }), frame.params?.ms ?? 50)
      return write({ id: frame.id, result: {} })
    case 'crash':
      process.exit(3)
      return
    case 'shutdown':
      write({ id: frame.id, result: {} })
      return process.exit(0)
    default:
      return write({ id: frame.id, error: { code: -32601, message: `no method ${frame.method}` } })
  }
})
