import { Clock, Duration, Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { clockWith } from './node-outage.fixture.ts'

const shortestBackoff = 400

const afterSignal = 'read -r _ < "$1.accept"; rm -f "$1" "$1.accept"; shift; exec "$@"'

export const lateTunnel = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const clock = yield* Clock.Clock
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  let waiting: string | undefined

  const shell = (script: string, path: string) =>
    spawner.exitCode(ChildProcess.make('/bin/sh', ['-c', script, 'sh', path])).pipe(Effect.orDie)

  const refuse = Effect.fnUntraced(function* (path: string) {
    const closed = Bun.listen({ unix: `${path}.closed`, socket: { data: () => undefined } })

    yield* fs.rename(`${path}.closed`, path).pipe(Effect.orDie)

    closed.stop(true)

    yield* shell('mkfifo "$1.accept"', path)
  })

  const accept = Effect.suspend(() => {
    const path = waiting

    waiting = undefined

    return path ? shell('echo > "$1.accept"', path) : Effect.void
  })

  return {
    clock: clockWith(clock, {
      sleep: (delay) =>
        Duration.toMillis(delay) < shortestBackoff
          ? Effect.andThen(accept, clock.sleep(delay))
          : clock.sleep(delay),
    }),
    delay: Effect.fnUntraced(function* (command: ChildProcess.Command) {
      const path =
        command._tag === 'StandardCommand' &&
        /\/tmp\/harness-ssh-[^/]+\/[\da-f-]{36}/u.exec(command.args.join(' '))?.[0]

      if (!path) {
        return yield* Effect.die('Expected a private local forward')
      }

      yield* refuse(path)

      waiting = path

      return ChildProcess.make(
        '/bin/sh',
        ['-c', afterSignal, 'sh', path, command.command, ...command.args],
        command.options,
      )
    }),
  }
})
