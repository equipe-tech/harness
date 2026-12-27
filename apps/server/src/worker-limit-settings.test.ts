import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Layer, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  capture,
  resultOf,
  run,
  serve,
  teamProvider,
  threadProject,
} from './scenario.test-utils.ts'
import { WorkerLimitStore } from './worker-limit-settings.ts'

const limitsOf = (database: string) =>
  Effect.map(Layer.build(WorkerLimitStore.sqlite(database)), Context.get(WorkerLimitStore))

const delegate = (task: string) => Stream.make(toolCall('delegate', task, { task }))

const message = (id: string, worker: string) =>
  Stream.make(toolCall('message_worker', id, { worker, text: 'Continue.' }))

test('applies each limit change to the next worker call, also within one response', async () => {
  await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const limits = yield* limitsOf(database)
      const settled = Deferred.makeUnsafe<ModelRequest>()

      const change = (limit: number) =>
        Stream.fromEffect(Effect.orDie(limits.set(limit))).pipe(Stream.drain)

      const provider = teamProvider(
        [
          () =>
            delegate('first').pipe(
              Stream.concat(delegate('refused')),
              Stream.concat(change(2)),
              Stream.concat(delegate('second')),
              Stream.concat(change(1)),
              Stream.concat(delegate('late')),
              Stream.concat(Stream.make(responseEnded('ToolUse'))),
            ),
          () =>
            message('message', provider.worker('first')).pipe(
              Stream.concat(change(2)),
              Stream.concat(message('retry', provider.worker('first'))),
              Stream.concat(Stream.make(responseEnded('ToolUse'))),
            ),
          capture(settled),
        ],
        {
          first: [() => Stream.make(assistantText('Done.'), responseEnded())],
          'Continue.': [() => Stream.make(assistantText('Continued.'), responseEnded())],
        },
      )

      yield* limits.set(1)

      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('start'), text: 'Split the work.' })

      const request = yield* Deferred.await(settled)

      const refusal = {
        _tag: 'Failed' as const,
        message: 'One response can make at most 1 worker call. Make the rest after these return.',
      }

      expect(resultOf(request, 'refused')?.outcome).toEqual(refusal)
      expect(resultOf(request, 'late')?.outcome).toEqual(refusal)

      expect(resultOf(request, 'second')?.outcome).toMatchObject({
        content: expect.stringContaining('is still working'),
      })

      expect(resultOf(request, 'message')?.outcome).toEqual({
        _tag: 'Failed',
        message: 'At most 1 worker call can be pending at once. Make the rest after these return.',
      })

      expect(resultOf(request, 'retry')?.outcome).toMatchObject({
        _tag: 'Completed',
        content: expect.stringContaining('Continued.'),
      })
    }),
  )
})

test('uses the default for an invalid saved limit and lets the user replace it', async () => {
  await run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      using db = new Database(database)
      const limits = yield* limitsOf(database)

      expect(yield* limits.get).toBe(64)

      for (const value of ['125', 'many']) {
        db.run(
          "INSERT OR REPLACE INTO workspace_settings (name, value) VALUES ('worker_limit', ?)",
          [value],
        )

        expect(yield* limits.get).toBe(64)
      }

      yield* limits.set(4)

      expect(yield* limits.get).toBe(4)
    }),
  )
})

test('refuses a worker call instead of assuming the default when the limit cannot be read', async () => {
  await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      using db = new Database(database)
      const settled = Deferred.makeUnsafe<ModelRequest>()

      const breakSettings = Stream.fromEffect(
        Effect.sync(() => db.run('ALTER TABLE workspace_settings RENAME TO moved_settings')),
      ).pipe(Stream.drain)

      const provider = teamProvider(
        [
          () =>
            breakSettings.pipe(
              Stream.concat(delegate('unread')),
              Stream.concat(Stream.make(responseEnded('ToolUse'))),
            ),
          capture(settled),
        ],
        {},
      )

      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('start'), text: 'Split the work.' })

      expect(resultOf(yield* Deferred.await(settled), 'unread')?.outcome).toEqual({
        _tag: 'Failed',
        message: 'Could not read the worker limit. Try this call again.',
      })
    }),
  )
})
