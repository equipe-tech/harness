import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { parkedRun, savedRun } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import { appendEvents, run, startedInput, tagged, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { peer, sent } from './thread-requests.events.fixture.ts'

const request = 'invitation:' + 'a'.repeat(64)
const toolCallId = ToolCallId.make('join')

const finished = {
  _tag: 'ToolCallFinished',
  toolCallId,
  runId: savedRun,
  outcome: { _tag: 'Completed', content: JSON.stringify({ request, status: 'completed' }) },
} as const

const sender = Effect.gen(function* () {
  const { id, database } = yield* threadProject
  const continued: Array<string> = []

  const restart = Effect.scoped(
    Effect.gen(function* () {
      const runs = yield* makeInterruptedRuns(database, () => false)

      yield* runs.resume({
        agentBusy: () => false,
        continueRun: (thread) => Effect.sync(() => continued.push(thread)),
      })

      using db = new Database(database, { readonly: true })

      return { continued, attempts: db.query('SELECT attempts FROM thread_run_resumes').values() }
    }),
  )

  return {
    id,
    append: (events: Parameters<typeof appendEvents>[2]) => appendEvents(database, id, events),
    history: savedEvents(database, id),
    restart,
  }
})

test('restart does not wake a user run for a saved invitation result or claim an attempt', () =>
  run(
    Effect.gen(function* () {
      const { id, append, restart } = yield* sender

      yield* append([...parkedRun({ join: request }), finished])

      expect(yield* restart).toEqual({ continued: [], attempts: [] })

      yield* append(startedInput(InputId.make('retry'), savedRun))

      expect(yield* restart).toEqual({ continued: [id], attempts: [[1]] })
    }),
  ))

test('restart continues a user run for pending private input beside a saved invitation result', () =>
  run(
    Effect.gen(function* () {
      const { id, append, restart } = yield* sender
      const [queued] = startedInput(InputId.make('private'), savedRun)

      yield* append([...parkedRun({ join: request }), finished, queued])

      expect(yield* restart).toEqual({ continued: [id], attempts: [[1]] })
    }),
  ))

test('restart cancels a parked invitation exactly once without continuing its sender', () =>
  run(
    Effect.gen(function* () {
      const { append, history, restart } = yield* sender

      yield* append([
        ...parkedRun({ join: 'marked' }),
        { ...sent(savedRun, peer, 'marked', false), invitation: ObjectiveId.make('goal') },
      ])

      expect(yield* restart).toEqual({ continued: [], attempts: [] })
      expect(yield* restart).toEqual({ continued: [], attempts: [] })

      const events = yield* history

      expect(tagged(events, 'ToolCallFinished')).toMatchObject([
        { toolCallId, outcome: { _tag: 'Cancelled' } },
      ])

      expect(projectThreadStatus(events, 0, false).failure?.reason).toBe('RunInterrupted')
    }),
  ))

test('a cancelled ordinary wait still allows interrupted-run recovery', () =>
  run(
    Effect.gen(function* () {
      const { id, append, restart } = yield* sender

      yield* append([
        ...parkedRun({ join: 'ordinary' }),
        { ...finished, outcome: { _tag: 'Cancelled' } },
      ])

      expect(yield* restart).toEqual({ continued: [id], attempts: [[1]] })
    }),
  ))

test('restart releases a stale invitation even after the interrupted-run window', () =>
  run(
    Effect.gen(function* () {
      const { append, history, restart } = yield* sender

      yield* append(parkedRun({ join: request }))

      yield* TestClock.adjust('61 minutes')

      expect(yield* restart).toEqual({ continued: [], attempts: [] })

      expect((yield* history).at(-1)).toMatchObject({
        _tag: 'ToolCallFinished',
        toolCallId,
        outcome: { _tag: 'Cancelled' },
      })
    }).pipe(Effect.provide(TestClock.layer())),
  ))
