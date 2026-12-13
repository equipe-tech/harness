import { expect, test } from 'bun:test'

import { WatchBackgroundCommands } from '@harness/contracts/background-command'
import type { BackgroundCommand, CommandSummary } from '@harness/contracts/background-command'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Deferred, Effect, Fiber, FileSystem, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { backgroundWatch } from './background-watch.ts'
import { run, runTimed } from './scenario.test-utils.ts'

test('output wakes only the matching log, not the list or another log', () =>
  run(
    Effect.gen(function* () {
      const sessions = yield* CommandSessions
      const { background } = sessions
      const fs = yield* FileSystem.FileSystem
      const threadId = ThreadId.make('output')

      const context = {
        threadId,
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('start'),
        workingDirectory: yield* fs.makeTempDirectoryScoped(),
      }

      const changes: Array<string> = []
      const finished = yield* Deferred.make<void>()

      background.subscribe(
        (_, __, command) => {
          changes.push(command?.status ?? 'removed')

          if (command?.finishedAt !== undefined) {
            Deferred.doneUnsafe(finished, Effect.void)
          }
        },
        { threadId, commandId: undefined },
      )

      yield* sessions.exec({ cmd: 'mkfifo gate' }, context)

      const { id, startedAt } = yield* sessions.startBackground(
        { command: 'cat gate; exec tail -f /dev/null' },
        context,
        () => Effect.void,
      )

      background.subscribe(() => changes.push('other command'), { threadId, commandId: id + 1 })

      background.subscribe(() => changes.push('other thread'), {
        threadId: ThreadId.make('other'),
        commandId: id,
      })

      const log = yield* Stream.toPull(
        backgroundWatch(background).WatchBackgroundLog({ id: threadId, commandId: id }),
      )

      expect((yield* log)[0]).toEqual({ output: '', truncated: false })

      yield* TestClock.adjust('1 second')

      yield* sessions.exec({ cmd: 'printf build > gate' }, context)

      expect((yield* log)[0]).toEqual({ output: 'build', truncated: false })
      expect(changes).toEqual(['running'])

      background.stop(threadId, id)

      yield* Deferred.await(finished)

      background.dismiss(threadId, id, startedAt)

      expect(changes).toEqual(['running', 'stopping', 'stopped', 'removed'])
    }).pipe(
      Effect.provide(
        CommandSessions.layerWithEnvironment({ ...process.env, SHELL: '/unsupported' }),
      ),
      Effect.provide(TestClock.layer()),
    ),
  ))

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
      log: () => ({ output, truncated: false }),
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

    expect((yield* log)[0]).toEqual({ output: 'first', truncated: false })

    const nextList = yield* Effect.forkChild(list, { startImmediately: true })
    const nextLog = yield* Effect.forkChild(log, { startImmediately: true })

    output += '\nsecond'

    publish({ ...command, lastLine: 'second' })

    yield* TestClock.adjust('1 second')

    expect((yield* Fiber.join(nextLog))[0]).toEqual({ output: 'first\nsecond', truncated: false })
    expect(nextList.pollUnsafe()).toBeUndefined()

    const failed: CommandSummary = { ...summary, status: 'error', finishedAt: 1010, exitCode: 1 }
    const encode = Schema.encodeSync(WatchBackgroundCommands.successSchema.success)

    publish({ ...command, ...failed, diagnostic: 'private' })

    expect((yield* Fiber.join(nextList))[0]).toEqual([failed])
    expect(encode([command])).toEqual([failed])
  }).pipe(runTimed, Effect.runPromise))
