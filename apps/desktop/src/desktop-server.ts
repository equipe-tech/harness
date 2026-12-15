import { homedir } from 'node:os'
import { join } from 'node:path'

import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import { localService } from '@harness/server/service-lifecycle'
import { Effect, Queue, Redacted, Schema, Stream } from 'effect'

import { attach } from './attach.ts'

export const desktopProfile = Effect.map(localDatabase, (database) => {
  const profile = new Bun.CryptoHasher('sha256').update(database).digest('hex')

  return join(homedir(), '.harness', 'desktop', profile)
})

const Request = Schema.Literals(['connect', 'install', 'restart', 'uninstall'])

type Request = typeof Request.Type

const nextRequest = (requests: Queue.Dequeue<Request>, owned: boolean) =>
  Queue.take(requests).pipe(
    Effect.repeat({ until: (action) => (owned ? action === 'install' : action !== 'install') }),
  )

export const connectDesktop = <E>(
  input: Stream.Stream<Uint8Array, E>,
  entry: string,
  send: (line: string, owner?: URL) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<Request>()

    const listen = input.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter(Schema.is(Request)),
      Stream.runForEach((action) => Queue.offer(requests, action)),
    )

    const serve = Effect.gen(function* () {
      yield* Queue.take(requests).pipe(Effect.repeat({ until: (action) => action === 'connect' }))

      let error: string | undefined

      const exchange = (link: Redacted.Redacted<string>, socket: string, owner?: URL) =>
        Effect.gen(function* () {
          const owned = owner !== undefined

          yield* send(JSON.stringify({ link: Redacted.value(link), socket, owned, error }), owner)

          const action = yield* nextRequest(requests, owned)

          return { action, socket }
        })

      const connect = withLocalServer(
        (url, link, socket) => exchange(link, socket, url),
        'Desktop',
      ).pipe(
        Effect.catchIf(
          (failure) => failure._tag === 'ServerOwnershipError' && failure.reason === 'Owned',
          () => Effect.flatMap(attach, ({ link, socket }) => exchange(link, socket)),
        ),
      )

      while (true) {
        const { action, socket } = yield* connect

        error =
          action === 'connect'
            ? undefined
            : yield* localService(action, { entry, socket }).pipe(
                Effect.match({
                  onSuccess: () => undefined,
                  onFailure: (failure) =>
                    failure._tag === 'ServiceError'
                      ? failure.message
                      : 'Check your startup configuration and permissions.',
                }),
              )
      }
    })

    yield* Effect.raceFirst(listen, serve)
  })
