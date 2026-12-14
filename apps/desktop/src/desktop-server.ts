import { homedir } from 'node:os'
import { join } from 'node:path'

import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import { Effect, Redacted } from 'effect'

import { attach } from './attach.ts'

export const desktopProfile = Effect.map(localDatabase, (database) => {
  const profile = new Bun.CryptoHasher('sha256').update(database).digest('hex')

  return join(homedir(), '.harness', 'desktop', profile)
})

export const connectDesktop = (send: (line: string, owner?: URL) => Effect.Effect<void>) => {
  const connection = (link: Redacted.Redacted<string>, socket: string, owner?: URL) =>
    send(JSON.stringify({ link: Redacted.value(link), socket, owned: owner !== undefined }), owner)

  return withLocalServer((url, link, socket) =>
    Effect.andThen(connection(link, socket, url), Effect.never),
  ).pipe(
    Effect.catchIf(
      (error) => error._tag === 'ServerOwnershipError' && error.reason === 'Owned',
      () => Effect.flatMap(attach, ({ link, socket }) => connection(link, socket)),
    ),
  )
}
