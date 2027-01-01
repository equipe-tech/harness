import { dirname, join } from 'node:path'

import { Deferred, Effect, FileSystem, Option, Schedule, Stream } from 'effect'

import { readServerState } from './local-connection.ts'
import { serviceChanged } from './service-manager.ts'
import type { userService } from './service-manager.ts'

const stopFile = (socket: string) => join(dirname(socket), 'stop')

export const awaitServiceStop = (socket: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const ready = yield* Deferred.make<void>()

    yield* fs
      .watch(dirname(socket), { onReady: () => Deferred.doneUnsafe(ready, Effect.void) })
      .pipe(
        Stream.merge(Stream.fromEffect(Deferred.await(ready))),
        Stream.filterEffect(() => fs.exists(stopFile(socket))),
        Stream.runHead,
      )
  })

export const stopConfirmedService = Effect.fnUntraced(function* (
  database: string,
  manager: Pick<ReturnType<typeof userService>, 'inspect'>,
  socket: string,
  pid: number,
) {
  const fs = yield* FileSystem.FileSystem
  const owner = Option.getOrUndefined(yield* readServerState(database))
  const current = yield* manager.inspect

  if (owner?.socket !== socket || owner.pid !== pid || current.pid !== pid) {
    return yield* serviceChanged()
  }

  yield* fs.writeFileString(stopFile(socket), '', { flag: 'wx', mode: 0o600 })

  const stopped = yield* manager.inspect.pipe(
    Effect.repeat({
      schedule: Schedule.spaced('100 millis'),
      while: (state) => state.pid === pid,
      times: 100,
    }),
  )

  if (stopped.pid !== 0 || Option.isSome(yield* readServerState(database))) {
    return yield* serviceChanged()
  }

  return stopped.loaded
})
