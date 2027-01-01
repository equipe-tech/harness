import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'

import { recordPlans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import {
  accepted,
  ended,
  inputId,
  queued,
  run,
  runId,
} from '../../../packages/thread-runtime/src/thread-lifecycle.fixture.ts'
import { answer, exchange } from './participant-view-waits.fixture.ts'

const progress: ThreadEventData = {
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('initial'),
  item: { _tag: 'AssistantText', text: 'Private progress' },
}

const observed = Effect.gen(function* () {
  const current = yield* exchange
  const { transformer, plans } = recordPlans()

  return {
    ...current,
    snapshot: current.read.pipe(Effect.provideService(Statement.CurrentTransformer, transformer)),
    plan: Effect.suspend(() => plans(current.sql)).pipe(Effect.map((steps) => steps.join('\n'))),
  }
})

test('seeks the first matching settlement after each directed receipt across private turns', () =>
  run(
    Effect.gen(function* () {
      const { append, conversation, snapshot, message, plan, share } = yield* observed
      const directed = { ...queued, text: 'Check', conversation }
      const withdrawn = InputId.make('withdrawn')
      const pending = InputId.make('pending')

      yield* append(
        { _tag: 'InputWithdrawn', inputId },
        answer(runId, 'Done'),
        ended,
        { ...directed, inputId: withdrawn },
        { _tag: 'InputWithdrawn', inputId: withdrawn },
        { _tag: 'InputWithdrawn', inputId: pending },
        { ...directed, inputId: pending },
        ...Array.from({ length: 32 }, (_, index) => {
          const id = InputId.make('private-' + index)
          const privateRun = RunId.make(id)

          return [
            { ...queued, inputId: id },
            { ...accepted, runId: privateRun, inputId: id },
            { ...ended, runId: privateRun },
          ]
        }).flat(),
      )

      expect((yield* snapshot).messages).toEqual([
        { ...message, state: 'Completed', answer: 'Done' },
        { ...message, inputId: withdrawn, state: 'Cancelled' },
        { ...message, inputId: pending, state: 'Queued' },
      ])

      expect(yield* share).toBe('Done')

      const steps = yield* plan

      expect(steps).toContain(
        'thread_events_input_settlement (thread_id=? AND <expr>=? AND sequence>?)',
      )

      expect(steps).not.toMatch(/thread_events_(lifecycle|delivery_settled_case)/u)
    }),
  ))

const toolEvents = (index: number): ReadonlyArray<ThreadEventData> => {
  const toolCallId = ToolCallId.make('step-' + index)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('progress-' + index),
      item: { _tag: 'ToolCall', name: 'read', toolCallId, arguments: {} },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'Private tool result' },
    },
  ]
}

test('seeks run boundaries and final text without replaying tool events on refresh', () =>
  run(
    Effect.gen(function* () {
      const { append, snapshot, message, plan, share } = yield* observed

      yield* append(progress)

      expect((yield* snapshot).messages).toEqual([{ ...message, state: 'Running' }])

      yield* append(...Array.from({ length: 64 }, (_, index) => toolEvents(index)).flat())

      expect((yield* snapshot).messages).toEqual([{ ...message, state: 'Running' }])

      const running = yield* plan

      yield* append(
        answer(runId, 'Ready.'),
        answer(runId, 'Complete.'),
        ended,
        answer(runId, 'Too late'),
      )

      expect((yield* snapshot).messages).toEqual([
        { ...message, state: 'Completed', answer: 'Ready.\n\nComplete.' },
      ])

      expect(yield* share).toBe('Ready.\n\nComplete.')

      for (const steps of [running, yield* plan]) {
        expect(steps).not.toMatch(/USING PRIMARY KEY \(thread_id=\? AND sequence[<>]/u)

        expect(steps).toContain(
          'thread_events_run_exchange (thread_id=? AND <expr>=? AND <expr>=? AND sequence>?)',
        )

        expect(steps).toContain(
          'thread_events_response_text (thread_id=? AND <expr>=? AND <expr>=? AND sequence>? AND sequence<?)',
        )
      }
    }),
  ))

test('refuses to publish through corrupt events and follows repairs to saved rows', () =>
  run(
    Effect.gen(function* () {
      const { filename, participant, append, read, share, message } = yield* exchange
      const result = answer(runId, 'Safe')

      yield* append(progress, result, ended)

      using db = new Database(filename)

      const edit = db.query(
        'UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = ?',
      )

      for (const [sequence, event] of [
        [2, accepted],
        [3, progress],
        [4, result],
      ] as const) {
        edit.run('bad json', participant, sequence)

        expect(yield* Effect.flip(read)).toMatchObject({ reason: 'Unavailable' })
        expect(yield* Effect.flip(share)).toMatchObject({ reason: 'Unavailable' })

        edit.run(JSON.stringify(event), participant, sequence)

        expect((yield* read).messages).toEqual([{ ...message, state: 'Completed', answer: 'Safe' }])
      }

      edit.run(JSON.stringify({ ...result, item: { _tag: 'AssistantText' } }), participant, 4)

      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'Unavailable' })
    }),
  ))
