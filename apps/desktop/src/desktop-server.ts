import { homedir } from 'node:os'
import { join } from 'node:path'

import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import {
  checkServiceInstall,
  desktopServiceStartup,
  desktopServiceUpgrade,
  localService,
} from '@harness/server/service-lifecycle'
import { Effect, Queue, Redacted, Schema, Semaphore, Stream } from 'effect'

import { attach } from './attach.ts'
import { nodeChannels } from './node-channels.ts'
import { nodeSession } from './node-session.ts'

export const desktopProfile = Effect.map(localDatabase, (database) => {
  const profile = new Bun.CryptoHasher('sha256').update(database).digest('hex')

  return join(homedir(), '.harness', 'desktop', profile)
})

const Request = Schema.Literals(['connect', 'install', 'restart', 'uninstall'])

type Request = typeof Request.Type

const isRequest = Schema.is(Request)

const nextRequest = (requests: Queue.Dequeue<Request>, owned: boolean) =>
  Queue.take(requests).pipe(
    Effect.repeat({ until: (action) => (owned ? action === 'install' : action !== 'install') }),
  )

const describeFailure = (failure: { readonly _tag: string; readonly message?: string }) =>
  failure._tag === 'ServiceError' && failure.message
    ? failure.message
    : 'Check your startup configuration and permissions.'

export const connectDesktop = <E>(
  input: Stream.Stream<Uint8Array, E>,
  entry: string,
  write: (line: string, owner?: URL) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<Request>()
    const output = yield* Semaphore.make(1)

    const send = (line: string, owner?: URL) =>
      output.withPermits(1)(write(line, owner).pipe(Effect.uninterruptible))

    const nodes = yield* nodeSession(join(homedir(), '.harness', 'nodes'), send)

    let quitting = false

    const listen = input.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        quitting ||= line === 'quit'

        if (line.startsWith(nodeChannels.prefix)) {
          return nodes(line)
        }

        return isRequest(line) ? Queue.offer(requests, line) : Effect.void
      }),
    )

    const serve = Effect.gen(function* () {
      const waitForConnect = Queue.take(requests).pipe(
        Effect.repeat({ until: (action) => action === 'connect' }),
      )

      yield* waitForConnect

      let error: string | undefined

      const exchange = (link: Redacted.Redacted<string>, socket: string, owner?: URL) =>
        Effect.gen(function* () {
          const owned = owner !== undefined

          const inspection = yield* Effect.result(
            owned ? Effect.succeed(undefined) : desktopServiceUpgrade({ entry, socket }),
          )

          if (inspection._tag === 'Failure') {
            yield* send(JSON.stringify({ inspectionFailed: true }))

            yield* waitForConnect

            return { action: 'connect' as const, socket, upgradeBuild: undefined }
          }

          const upgradeBuild = inspection.success
          const upgrade = upgradeBuild !== undefined

          while (true) {
            yield* send(
              JSON.stringify({ link: Redacted.value(link), socket, owned, upgrade, error }),
              owner,
            )

            const action = yield* nextRequest(requests, owned)

            if (action !== 'install') {
              return { action, socket, upgradeBuild }
            }

            const check = yield* Effect.result(checkServiceInstall)

            if (check._tag === 'Success') {
              return { action, socket, upgradeBuild }
            }

            error = describeFailure(check.failure)
          }
        })

      const pending = desktopServiceStartup(entry, send(JSON.stringify({ starting: true })))

      const connect = withLocalServer(
        (url, link, socket) => exchange(link, socket, url),
        'Desktop',
        (updating) => send(JSON.stringify({ updating })),
        () => quitting,
      ).pipe(
        Effect.catchIf(
          (failure) => failure._tag === 'ServerOwnershipError' && failure.reason === 'Owned',
          () => Effect.flatMap(attach(pending), ({ link, socket }) => exchange(link, socket)),
        ),
      )

      while (true) {
        const { action, socket, upgradeBuild } = yield* connect

        error =
          action === 'connect'
            ? undefined
            : yield* localService(action, {
                entry,
                socket,
                ...(upgradeBuild && { upgradeBuild }),
              }).pipe(
                Effect.match({
                  onSuccess: () => undefined,
                  onFailure: describeFailure,
                }),
              )

        if (upgradeBuild && error) {
          yield* send(JSON.stringify({ upgradeFailure: error }))

          return yield* Effect.never
        }
      }
    })

    yield* Effect.raceFirst(listen, serve)
  }).pipe(Effect.scoped)
