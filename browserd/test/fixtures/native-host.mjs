// A stand-in for the Circle app in tests: Chrome starts this as the native messaging host for
// Circle's extension; it puts the extension straight on browserd's admin socket (`link.attach`).
// The real path goes through the Circle app and the home server; the frames are the same.
// Argument after the script: the admin socket path (from the wrapper Chrome runs).
import { connect } from 'node:net'

const adminSocket = process.argv[2]
let input = Buffer.alloc(0)
let socket
let buffer = ''

function toChrome(message) {
  const body = Buffer.from(JSON.stringify(message))
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length)
  process.stdout.write(Buffer.concat([head, body]))
}

process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk])
  while (input.length >= 4) {
    const size = input.readUInt32LE(0)
    if (input.length < 4 + size) break
    const message = JSON.parse(input.subarray(4, 4 + size).toString())
    input = input.subarray(4 + size)
    if (message.type === 'hello' && !socket) {
      socket = connect(adminSocket)
      socket.setEncoding('utf8')
      socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, method: 'link.attach', params: { hello: message } })}\n`))
      let attached = false
      socket.on('data', data => {
        buffer += data
        let i
        while ((i = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, i)
          buffer = buffer.slice(i + 1)
          const frame = JSON.parse(line)
          if (!attached) {
            attached = true
            toChrome({ type: 'ready', agent: 'test' })
          } else toChrome(frame)
        }
      })
      socket.on('close', () => process.exit(0))
    } else if (socket) socket.write(`${JSON.stringify(message)}\n`)
  }
})
process.stdin.on('end', () => process.exit(0))
