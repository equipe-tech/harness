import { Data, Effect, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

class SleepInhibitorExited extends Data.TaggedError('SleepInhibitorExited')<{
  readonly exitCode: number
}> {}

const inhibitor = (command: string, args: ReadonlyArray<string>) =>
  ChildProcess.make(command, args, { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })

type Inhibitors = Partial<Record<NodeJS.Platform, (pid: string) => ChildProcess.Command>>

const inhibitors = (assertions: ReadonlyArray<string>, lock: string): Inhibitors => ({
  darwin: (pid) => inhibitor('caffeinate', [...assertions, '-w', pid]),
  linux: (pid) =>
    inhibitor('systemd-inhibit', [
      `--what=${lock}`,
      '--who=Harness',
      '--why=Agents are working',
      '--mode=block',
      'tail',
      `--pid=${pid}`,
      '-f',
      '/dev/null',
    ]),
})

export const systemSleep = inhibitors(['-i', '-s'], 'sleep')

export const displaySleep = inhibitors(['-d'], 'idle')

const backoff = Schedule.min([Schedule.exponential('5 seconds'), Schedule.spaced('10 minutes')])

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

export const keepAwake = Effect.fnUntraced(function* (
  working: Stream.Stream<boolean>,
  held: Inhibitors,
) {
  const command = held[process.platform]?.(String(process.pid))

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
