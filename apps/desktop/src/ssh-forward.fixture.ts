import { createConnection, createServer } from 'node:net'

const [, , local, remote, mode] = process.argv

if (!local || !remote) {
  throw new Error('Expected two private sockets')
}

if (mode === 'stubborn') {
  process.on('SIGTERM', () => undefined)
}

createServer((client) => {
  const server = createConnection(remote)

  client.once('close', () => server.destroy())

  client.once('error', () => client.destroy())

  server.once('error', () => server.destroy())

  server.once('close', () => client.destroy())

  client.pipe(server).pipe(client)
}).listen(local)
