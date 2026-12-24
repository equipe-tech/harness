import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { makeRequestTracker } from './request-reconciliation.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'

test('a failed resume cannot use its own ownership hint to bypass retry backoff', () =>
  run(
    Effect.gen(function* () {
      const { database, id: source } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const changes = makeThreadChanges()
      const request = InputId.make('sent')
      const runId = RunId.make('sender')
      const toolCallId = ToolCallId.make('join')
      const first = yield* Deferred.make<void>()
      const resumed = yield* Deferred.make<void>()
      let attempts = 0

      yield* store.appendBatch(source, [
        { _tag: 'InputAccepted', runId, inputId: InputId.make('user') },
        {
          _tag: 'ThreadRequested',
          runId,
          toolCallId: ToolCallId.make('send'),
          target: ThreadId.make('client'),
          request,
          text: 'Check',
          notify: false,
        },
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('waiting'),
          item: { _tag: 'ToolCall', toolCallId, name: 'wait_thread', arguments: { request } },
        },
        { _tag: 'ToolCallStarted', runId, toolCallId },
        {
          _tag: 'ThreadRequestClosed',
          request,
          status: 'completed',
          targetRun: RunId.make('client-run'),
        },
      ])

      yield* makeRequestTracker(database, store, makeCoordination(database), {
        changes,
        agentBusy: () => false,
        place: () => Effect.die('Unexpected placement'),
        cancelAgent: () => Effect.die('Unexpected cancellation'),
        submitAgent: () => Effect.die('Unexpected submission'),
        resumeAcceptedAgent: () => Effect.die('Unexpected input recovery'),
        resumeAgent: (id) =>
          Effect.gen(function* () {
            attempts++

            if (attempts === 1) {
              changes.publish(id, 'Durable')

              yield* Deferred.succeed(first, undefined)

              return yield* new WorkspaceError({ reason: 'Busy' })
            }

            yield* store
              .append(id, {
                _tag: 'ToolCallFinished',
                runId,
                toolCallId,
                outcome: { _tag: 'Completed', content: '{"status":"completed"}' },
              })
              .pipe(Effect.orDie)

            yield* Deferred.succeed(resumed, undefined)
          }),
      })

      yield* Deferred.await(first)

      changes.publish(source, 'Interactive')

      yield* TestClock.adjust('0 millis')

      expect(attempts).toBe(1)

      yield* TestClock.adjust('1 second')

      yield* Deferred.await(resumed)

      expect(attempts).toBe(2)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a request watches only the two involved threads and workspace-wide changes', () =>
  run(
    Effect.gen(function* () {
      const source = ThreadId.make('source')
      const target = ThreadId.make('target')
      const other = ThreadId.make('other')
      const changes = makeThreadChanges()
      const inbox = yield* changes.subscribeWorkspace(() => false, [source, target])

      changes.publish(other, 'Durable')

      changes.publish(target, 'Interactive')

      expect([...(yield* inbox.take)]).toEqual(['Interactive'])

      changes.publish(other, 'Interactive')

      changes.publish(source, 'Durable')

      expect([...(yield* inbox.take)]).toEqual(['Durable'])

      changes.publishWorkspace('Resume')

      expect([...(yield* inbox.take)]).toEqual(['Resume'])
    }),
  ))
