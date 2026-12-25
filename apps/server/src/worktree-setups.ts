import type { DelegatedTask, WorkerCall } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Exit } from 'effect'

import type { TaskWorktrees } from './task-worktrees.ts'

const concurrentSetups = 8

type Begin = TaskWorktrees['begin']

type Setup = {
  readonly coordinator: ThreadId
  readonly sequence: number
  readonly worker: ThreadId
  exit?: Exit.Exit<boolean, Effect.Error<ReturnType<Begin>>>
}

const keyOf = (coordinator: ThreadId, sequence: number) => `${coordinator}:${sequence}`

export const makeWorktreeSetups = Effect.fnUntraced(function* (begin: Begin, finished: () => void) {
  const scope = yield* Effect.scope
  const setups = new Map<string, Setup>()

  const running = () => Array.from(setups.values()).filter(({ exit }) => exit === undefined)

  const held = (coordinator: ThreadId, sequence: number) => {
    const setup = setups.get(keyOf(coordinator, sequence))

    return setup === undefined ? running().length >= concurrentSetups : setup.exit === undefined
  }

  const outcome = (key: string) =>
    Effect.gen(function* () {
      const exit = setups.get(key)?.exit

      if (exit === undefined) {
        return 'SettingUp'
      }

      if (Exit.isSuccess(exit) && !exit.value) {
        return 'Refused'
      }

      setups.delete(key)

      return yield* Effect.as(exit, 'Ready' as const)
    })

  const advance = (coordinator: ThreadId, task: DelegatedTask, call: WorkerCall) =>
    Effect.suspend(() => {
      if (!task.isolation) {
        return Effect.succeed('Ready' as const)
      }

      const key = keyOf(coordinator, call.sequence)

      if (setups.has(key) || held(coordinator, call.sequence)) {
        return outcome(key)
      }

      const setup: Setup = { coordinator, sequence: call.sequence, worker: task.worker }

      setups.set(key, setup)

      return begin(coordinator, task, call).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            setup.exit = exit

            finished()
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.andThen(outcome(key)),
      )
    })

  const settingUp = (worker: ThreadId) => running().some((setup) => setup.worker === worker)

  const forget = (settled: (setup: Setup) => boolean) => {
    for (const [key, setup] of setups) {
      if (setup.exit !== undefined && settled(setup)) {
        setups.delete(key)
      }
    }
  }

  const settle = (coordinator: ThreadId, pending: ReadonlyArray<WorkerCall>) => {
    forget(
      (setup) =>
        setup.coordinator === coordinator &&
        !pending.some(({ sequence }) => sequence === setup.sequence),
    )
  }

  return { held, advance, settingUp, forget, settle }
})
