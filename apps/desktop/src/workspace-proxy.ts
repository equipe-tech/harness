import { lstat } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'

import type { Session } from 'electron'

const socks4Connect = (port: number) => {
  const request = Buffer.from([4, 1, 0, 0, 127, 0, 0, 1, 0])

  request.writeUInt16BE(port, 2)

  return request
}

const granted = Buffer.from([0, 90, 0, 0, 0, 0, 0, 0])

const forward = (client: Socket, socket: string) => {
  const server = createConnection(socket)

  client.once('close', () => server.destroy())

  server.once('error', () => client.destroy())

  server.once('close', () => client.destroy())

  server.once('connect', () => {
    void lstat(socket).then(
      (file) => {
        if (!file.isSocket() || file.uid !== process.getuid?.()) {
          client.destroy()

          return
        }

        client.write(granted)

        client.pipe(server).pipe(client)
      },
      () => client.destroy(),
    )
  })
}

const accept = (client: Socket, expected: Buffer, socket: string) => {
  client.once('error', () => client.destroy())

  const handshake = () => {
    const request: unknown = client.read(expected.length)

    if (request === null) {
      return
    }

    client.off('readable', handshake)

    if (Buffer.isBuffer(request) && request.equals(expected)) {
      forward(client, socket)
    } else {
      client.destroy()
    }
  }

  client.on('readable', handshake)
}

export const bindWorkspace = async (session: Session, url: URL, socket: string) => {
  const expected = socks4Connect(Number(url.port || 80))
  const proxy = createServer((client) => accept(client, expected, socket))

  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject)

    proxy.listen(0, '127.0.0.1', resolve)
  })

  const address = proxy.address()

  if (!address || typeof address === 'string') {
    throw new Error('No desktop proxy address')
  }

  await session.setProxy({
    mode: 'fixed_servers',
    proxyRules: `socks4://127.0.0.1:${address.port}`,
    proxyBypassRules: '<-loopback>;avatars.githubusercontent.com',
  })

  await session.closeAllConnections()

  const expectedRoute = `SOCKS 127.0.0.1:${address.port}`

  for (const scheme of ['http', 'ws']) {
    if ((await session.resolveProxy(`${scheme}://${url.host}/`)) !== expectedRoute) {
      throw new Error('Desktop traffic is not bound to the private socket')
    }
  }

  return () => proxy.close()
}
