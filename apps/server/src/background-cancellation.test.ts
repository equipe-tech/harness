import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Result, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, run, serve, threadProject } from './scenario.test-utils.ts'

test('cancelling the only queued input settles a deferred exit without resuming', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id, fs } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const queued = InputId.make('queued')

      const provider = scriptedProvider([
        () =>
          Stream.make(
            exec(
              'build',
              `await tools.background_command({
            action: 'start', command: 'mkfifo gate && exec 3<>gate; printf ready; read line <&3', completion: 'resume'
          })`,
            ),
            responseEnded('ToolUse'),
          ),
        () => Stream.make(assistantText('Started.'), responseEnded()),
      ])

      const execution = yield* serve(database, provider)
      const commands = execution.background

      if (!commands) {
        throw new Error('Missing command service')
      }

      yield* execution.submit({ id, inputId: InputId.make('start'), text: 'Start.' })

      yield* pollUntil(
        store.read(id),
        (events) =>
          events.some((event) => event._tag === 'RunEnded') &&
          commands.list(id)[0]?.lastLine === 'ready',
      )

      const unlocked = pollUntil(
        withThreadLock(database, id, Effect.void).pipe(Effect.result),
        Result.isSuccess,
      )

      yield* unlocked

      yield* store.append(id, {
        _tag: 'InputQueued',
        inputId: queued,
        text: 'Pending request',
        delivery: 'Interrupt',
        mentions: [],
        attachments: [],
      })

      yield* fs.writeFileString(join(cwd, 'gate'), 'go\n')

      yield* pollUntil(store.read(id), (events) =>
        events.some((event) => event._tag === 'CommandSessionClosed'),
      )

      yield* unlocked

      expect(commands.exits.get(id)?.size).toBe(1)

      yield* execution.cancelInput(id, queued)

      const saved = yield* pollUntil(store.read(id), () => !commands.exits.has(id))

      expect(saved.slice(-3)).toMatchObject([
        { _tag: 'CommandSessionClosed', reason: 'Exited', background: { status: 'completed' } },
        { _tag: 'InputAccepted', inputId: queued },
        { _tag: 'RunCancelled' },
      ])

      expect(provider.requests).toHaveLength(2)
    }),
  ))
