import { Data, Effect, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

class SleepInhibitorExited extends Data.TaggedError('SleepInhibitorExited')<{
  readonly exitCode: number
}> {}

const inhibitor = (command: string, args: ReadonlyArray<string>) =>
  ChildProcess.make(command, args, { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })

const inhibitors: Partial<Record<NodeJS.Platform, (pid: string) => ChildProcess.Command>> = {
  darwin: (pid) => inhibitor('caffeinate', ['-i', '-s', '-w', pid]),
  linux: (pid) =>
    inhibitor('systemd-inhibit', [
      '--what=sleep',
      '--who=Harness',
      '--why=Agents are working',
      '--mode=block',
      'tail',
      `--pid=${pid}`,
      '-f',
      '/dev/null',
    ]),
}

const backoff = Schedule.min([Schedule.exponential('5 seconds'), Schedule.spaced('10 minutes')])

export const activeWork = (
  working: Stream.Stream<boolean>,
  waiting: Stream.Stream<boolean>,
): Stream.Stream<boolean> =>
  Stream.zipLatestWith(
    working,
    Stream.concat(Stream.make(false), waiting),
    (runs, waits) => runs || waits,
  )

export const holdWhileWorking = <E, R>(
  working: Stream.Stream<boolean, E, R>,
  hold: Effect.Effect<void>,
) =>
  working.pipe(
    Stream.changes,
    Stream.switchMap((busy) =>
      busy ? Stream.succeed(true) : Stream.fromEffect(Effect.as(Effect.sleep('60 seconds'), false)),
    ),
    Stream.changes,
    Stream.switchMap((held) => (held ? Stream.fromEffect(hold) : Stream.empty)),
    Stream.runDrain,
  )

export const keepAwake = Effect.fnUntraced(function* (working: Stream.Stream<boolean>) {
  const command = inhibitors[process.platform]?.(String(process.pid))

  if (command === undefined) {
    return
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const inhibit = spawner.spawn(command).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.flatMap((exitCode) => Effect.fail(new SleepInhibitorExited({ exitCode }))),
    Effect.scoped,
    Effect.tapError((error) => Effect.logWarning('The sleep inhibitor stopped.', { error })),
    Effect.retry(backoff),
    Effect.ignore,
  )

  yield* holdWhileWorking(
    working,
    Effect.logInfo('Starting the sleep inhibitor while agents work.').pipe(
      Effect.andThen(inhibit),
      Effect.ensuring(Effect.logInfo('Stopped the sleep inhibitor.')),
    ),
  )
})
