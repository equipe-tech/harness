import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

const delay = (from: Socket, to: Socket, ms: number) => {
  from.on('data', (chunk) => setTimeout(() => to.write(chunk), ms))

  from.once('error', () => to.destroy())

  from.once('close', () => setTimeout(() => to.destroy(), ms))
}

export const delayedSocket = Effect.fnUntraced(function* (target: string, roundTripMs: number) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'delay-' })
  const socket = join(directory, 'server.sock')

  const proxy = createServer((client) => {
    const server = createConnection(target)

    delay(client, server, roundTripMs / 2)

    delay(server, client, roundTripMs / 2)
  })

  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      proxy.listen(socket, () => resume(Effect.void))
    }),
    () => Effect.sync(() => proxy.close()),
  )

  return socket
})
