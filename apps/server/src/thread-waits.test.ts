import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { TaskDelegation } from '@harness/agent-loop/task-delegation'
import { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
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
  { database, source, target, allow }: Effect.Success<typeof projectPair>,
  sender: ReadonlyArray<ThreadEventData>,
  recipient: ReadonlyArray<ThreadEventData> = [],
) {
  const { service } = yield* makeThreadRequests(database, yield* makeThreadAuthority)
  const output = yield* ToolOutputSpill.pipe(Effect.provide(ToolOutputSpill.layer()))
  const revoke = yield* Effect.cached(allow(false))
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

test('turning collaboration off prevents a projected answer from reaching the sender', () =>
  run(
    Effect.gen(function* () {
      const pair = yield* projectPair

      const { projected, saved, delivered } = yield* waitAcrossRevocation(pair, [completed])

      expect(projected).toMatchObject({ content: expect.stringContaining('Private answer.') })
      expect(saved).toMatchObject([{ toolCallId: 'join', outcome: { _tag: 'Failed' } }])
      expect(delivered).toMatchObject({ _tag: 'Failed' })
    }),
  ))

test('turning collaboration off before commit blocks live waiting status', () =>
  run(
    Effect.gen(function* () {
      const pair = yield* projectPair

      const { projected, saved, delivered } = yield* waitAcrossRevocation(
        pair,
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
