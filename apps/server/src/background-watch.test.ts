import { expect, test } from 'bun:test'

import { WatchBackgroundCommands } from '@harness/contracts/background-command'
import type { BackgroundCommand, CommandSummary } from '@harness/contracts/background-command'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { backgroundWatch } from './background-watch.ts'
import { runTimed } from './scenario.test-utils.ts'

test('publishes only status metadata to the list and streams output to the open log', () =>
  Effect.gen(function* () {
    const id = ThreadId.make('build-thread')
    const listeners = new Set<(thread: ThreadId, key: number, command: BackgroundCommand) => void>()

    const summary: CommandSummary = {
      id: 17,
      name: 'Build',
      completion: 'notify',
      status: 'running',
      startedAt: 10,
    }

    let output = 'first'

    let command: BackgroundCommand = {
      ...summary,
      command: 'build --token private',
      lastLine: 'first',
    }

    const watch = backgroundWatch({
      list: () => [command],
      detail: () => ({ command: command.command, output, truncated: false }),
      subscribe: (listener) => {
        listeners.add(listener)

        return () => listeners.delete(listener)
      },
    })

    const publish = (next: BackgroundCommand) => {
      command = next

      for (const listener of listeners) {
        listener(id, next.id, next)
      }
    }

    const list = yield* Stream.toPull(watch.WatchBackgroundCommands({ id }))

    expect((yield* list)[0]).toEqual([summary])

    const log = yield* Stream.toPull(watch.WatchBackgroundLog({ id, commandId: 17 }))

    expect((yield* log)[0]).toEqual({
      command: 'build --token private',
      output: 'first',
      truncated: false,
    })

    const nextList = yield* Effect.forkChild(list, { startImmediately: true })
    const nextLog = yield* Effect.forkChild(log, { startImmediately: true })

    output += '\nsecond'

    publish({ ...command, lastLine: 'second' })

    yield* TestClock.adjust('1 second')

    expect((yield* Fiber.join(nextLog))[0]).toMatchObject({
      output: 'first\nsecond',
      truncated: false,
    })

    expect(nextList.pollUnsafe()).toBeUndefined()

    const failed: CommandSummary = { ...summary, status: 'error', finishedAt: 1010, exitCode: 1 }
    const encode = Schema.encodeSync(WatchBackgroundCommands.successSchema.success)

    publish({ ...command, ...failed, diagnostic: 'private' })

    expect((yield* Fiber.join(nextList))[0]).toEqual([failed])
    expect(encode([command])).toEqual([failed])
  }).pipe(runTimed, Effect.runPromise))

const command = (id: number, status: BackgroundCommand['status']): BackgroundCommand => ({
  id,
  name: 'Deploy with key',
  completion: 'notify',
  status,
  startedAt: 10,
  command: 'deploy --token private',
  lastLine: 'private',
  ...(status === 'completed' && { finishedAt: 20 }),
})

test('counts the commands that still run in each thread without their names or texts', () =>
  Effect.gen(function* () {
    const [api, web] = [ThreadId.make('api'), ThreadId.make('web')]
    const listeners = new Set<(thread: ThreadId, key: number, command: BackgroundCommand) => void>()

    const commands = new Map([
      [api, [command(1, 'running'), command(2, 'stopping'), command(3, 'completed')]],
      [web, [command(1, 'completed')]],
    ])

    const watch = backgroundWatch({
      list: (id) => commands.get(id) ?? [],
      detail: () => undefined,
      subscribe: (listener) => {
        listeners.add(listener)

        return () => listeners.delete(listener)
      },
    })

    const counts = yield* Stream.toPull(watch.WatchRunningCommands({ threads: [api, web] }))

    expect((yield* counts)[0]).toEqual([{ thread: api, running: 2 }])

    const next = yield* Effect.forkChild(counts, { startImmediately: true })
    const ended = command(1, 'completed')

    commands.set(api, [ended])

    for (const listener of listeners) {
      listener(api, 1, ended)
    }

    yield* TestClock.adjust('1 second')

    expect((yield* Fiber.join(next))[0]).toEqual([])
  }).pipe(runTimed, Effect.runPromise))
