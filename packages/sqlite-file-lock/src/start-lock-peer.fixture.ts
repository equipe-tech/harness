import { rm } from 'node:fs/promises'

export const free = { active: false, dedicated: true, immediate: 'taken', exclusive: 'taken' }

export const refused = {
  Immediate: {
    active: false,
    dedicated: false,
    immediate: 'SQLITE_BUSY',
    exclusive: 'SQLITE_BUSY',
  },
  Exclusive: {
    active: true,
    dedicated: false,
    immediate: 'SQLITE_BUSY',
    exclusive: 'SQLITE_BUSY',
  },
} as const

export type PeerCommand =
  | { readonly _tag: 'Inspect'; readonly filename: string }
  | { readonly _tag: 'Hold'; readonly filename: string }
  | { readonly _tag: 'Release' }

export const startLockPeer = async () => {
  let reply = Promise.withResolvers<unknown>()

  const child = Bun.spawn(
    [process.execPath, new URL('./lock-peer.fixture.ts', import.meta.url).pathname],
    {
      ipc: (message) => reply.resolve(message),
      onExit: () => reply.reject(new Error('The peer process exited')),
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )

  await reply.promise

  const ask = (command: PeerCommand) => {
    reply = Promise.withResolvers()

    child.send(command)

    return reply.promise
  }

  return {
    inspect: (filename: string) => ask({ _tag: 'Inspect', filename }),
    hold: (filename: string) => ask({ _tag: 'Hold', filename }),
    release: () => ask({ _tag: 'Release' }),
    stop: async (directory: string) => {
      reply.promise.catch(() => undefined)

      child.kill()

      await child.exited

      await rm(directory, { force: true, recursive: true })
    },
  }
}

export const requireHold = (
  reserve: (filename: string) => (() => void) | undefined,
  filename: string,
) => {
  const release = reserve(filename)

  if (!release) {
    throw new Error('Expected a reservation')
  }

  return release
}
