import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { TaskDelegation } from '@harness/agent-loop/task-delegation'
import { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import type { SetCoordination } from '@harness/contracts/coordination'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Layer, Stream } from 'effect'

import {
  loopScenario,
  responseEnded,
  scriptedProvider,
  stop,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { resultOf, run } from './scenario.test-utils.ts'
import { projectPair } from './thread-requests.fixture.ts'
import { makeThreadRequests } from './thread-requests.ts'

const request = InputId.make('review')
const targetRun = RunId.make('client-run')

const completed = {
  _tag: 'ThreadRequestClosed',
  request,
  status: 'completed',
  answer: 'Private answer.',
  targetRun,
} as const

const waitAcrossRevocation = Effect.fnUntraced(function* (
  { database, source, target, project, policy }: Effect.Success<typeof projectPair>,
  change: typeof SetCoordination.Type.change,
  sender: ReadonlyArray<ThreadEventData>,
  recipient: ReadonlyArray<ThreadEventData> = [],
) {
  yield* policy.set({ project, change: { _tag: 'Grant', field: 'results', checked: true } })

  const { service } = yield* makeThreadRequests(database)
  const output = yield* ToolOutputSpill.pipe(Effect.provide(ToolOutputSpill.layer()))
  const revoke = yield* Effect.cached(policy.set({ project, change }).pipe(Effect.orDie))
  const projected: Array<ToolOutcome> = []

  const spill = Layer.succeed(ToolOutputSpill, {
    ...output,
    project: (reply, identity) => {
      projected.push(reply)

      return output.project(reply, identity).pipe(Effect.tap(() => revoke))
    },
  })

  const provider = scriptedProvider([
    () => Stream.make(toolCall('wait_thread', 'join', { request }), responseEnded('ToolUse')),
    stop,
  ])

  const program = Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* store.appendBatch(target, recipient)

    yield* store.appendBatch(source, [
      {
        _tag: 'ThreadRequested',
        request,
        runId: RunId.make('sender-run'),
        toolCallId: ToolCallId.make('send'),
        target,
        text: 'Review.',
        notify: false,
      },
      ...sender,
    ])

    yield* loop.submit(source, 'Check progress.', 'Interrupt')

    yield* loop.run(source)

    return yield* store.read(source)
  })

  const history = yield* loopScenario(provider.layer, [], program, database, undefined, spill).pipe(
    Effect.provide(TaskDelegation.layer()),
    Effect.provideService(ThreadCoordination, service),
  )

  const saved = history.filter((event) => event._tag === 'ToolCallFinished')
  const delivered = resultOf(provider.requestAt(1), 'join')?.outcome

  return { projected: projected[0], saved, delivered }
})

test('a wait commits only status when sharing is revoked after projecting the answer', () =>
  run(
    Effect.gen(function* () {
      const pair = yield* projectPair

      const { projected, saved, delivered } = yield* waitAcrossRevocation(
        pair,
        { _tag: 'Grant', field: 'results', checked: false },
        [completed],
      ).pipe(Effect.provide(threadDatabaseWorkers(pair.database)))

      expect(projected).toMatchObject({ content: expect.stringContaining('Private answer.') })

      const outcome: ToolOutcome = {
        _tag: 'Completed',
        content: JSON.stringify({
          thread: pair.target,
          request: 'review',
          status: 'completed',
          run: 'client-run',
        }),
      }

      expect(saved).toMatchObject([{ toolCallId: 'join', outcome }])
      expect(delivered).toEqual(outcome)
    }),
  ))

test('revoking contact prevents the answer and its status fallback from reaching the sender', () =>
  run(
    Effect.gen(function* () {
      const pair = yield* projectPair

      const { projected, saved, delivered } = yield* waitAcrossRevocation(
        pair,
        { _tag: 'Recipient', thread: pair.target, checked: false },
        [completed],
      )

      expect(projected).toMatchObject({ content: expect.stringContaining('Private answer.') })
      expect(saved).toMatchObject([{ toolCallId: 'join', outcome: { _tag: 'Failed' } }])
      expect(delivered).toMatchObject({ _tag: 'Failed' })
    }),
  ))

test('revoking contact before commit blocks live waiting status', () =>
  run(
    Effect.gen(function* () {
      const pair = yield* projectPair

      const { projected, saved, delivered } = yield* waitAcrossRevocation(
        pair,
        { _tag: 'Recipient', thread: pair.target, checked: false },
        [],
        [
          { _tag: 'InputAccepted', inputId: request, runId: targetRun },
          {
            _tag: 'QuestionAsked',
            runId: targetRun,
            toolCallId: ToolCallId.make('ask'),
            questions: [{ question: 'Which account?', field: 'ShortText', options: [] }],
          },
        ],
      )

      expect(projected).toMatchObject({ content: expect.stringContaining('"status":"waiting"') })
      expect(saved).toMatchObject([{ toolCallId: 'join', outcome: { _tag: 'Failed' } }])
      expect(delivered).toMatchObject({ _tag: 'Failed' })
    }),
  ))
