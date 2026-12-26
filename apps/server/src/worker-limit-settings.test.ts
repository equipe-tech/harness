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
            Stream.make(
              toolCall('message_worker', 'message', {
                worker: provider.worker('first'),
                text: 'Continue.',
              }),
              responseEnded('ToolUse'),
            ),
          capture(settled),
        ],
        { first: [() => Stream.make(assistantText('Done.'), responseEnded())] },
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
    }),
  )
})

test('uses the default for an invalid saved limit and lets the user replace it', async () => {
  await run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      using db = new Database(database)
      const limits = yield* limitsOf(database)

      expect(yield* limits.get).toBe(16)

      for (const value of ['64', 'many']) {
        db.run(
          "INSERT OR REPLACE INTO workspace_settings (name, value) VALUES ('worker_limit', ?)",
          [value],
        )

        expect(yield* limits.get).toBe(16)
      }

      yield* limits.set(4)

      expect(yield* limits.get).toBe(4)
    }),
  )
})
