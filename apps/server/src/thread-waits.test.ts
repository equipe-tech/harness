import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { TaskDelegation } from '@harness/agent-loop/task-delegation'
import { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer } from 'effect'

import {
  loopScenario,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { resultOf, run, startedInput } from './scenario.test-utils.ts'
import { sent } from './thread-requests.events.fixture.ts'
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

const senderRun = RunId.make('sender-run')
const toolCallId = ToolCallId.make('join')
const responseId = ResponseId.make('waiting')

const parked: ReadonlyArray<ThreadEventData> = [
  ...startedInput(InputId.make('user'), senderRun),
  {
    _tag: 'ItemCompleted',
    runId: senderRun,
    responseId,
    item: { _tag: 'ToolCall', toolCallId, name: 'wait_thread', arguments: { request } },
  },
  {
    _tag: 'ResponseEnded',
    runId: senderRun,
    responseId,
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  },
  { _tag: 'ToolCallStarted', runId: senderRun, toolCallId },
]

test('turning collaboration off prevents a projected answer from reaching the sender', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target, allow } = yield* projectPair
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

      const provider = scriptedProvider([stop])

      const program = Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* store.appendBatch(source, [
          sent(senderRun, target, 'review', false),
          completed,
          ...parked,
        ])

        yield* loop.run(source)

        return yield* store.read(source)
      })

      const history = yield* loopScenario(
        provider.layer,
        [],
        program,
        database,
        undefined,
        spill,
      ).pipe(
        Effect.provide(TaskDelegation.layer()),
        Effect.provideService(ThreadCoordination, service),
      )

      const saved = history.filter((event) => event._tag === 'ToolCallFinished')

      expect(projected[0]).toMatchObject({ content: expect.stringContaining('Private answer.') })
      expect(saved).toMatchObject([{ toolCallId: 'join', outcome: { _tag: 'Failed' } }])
      expect(resultOf(provider.requestAt(0), 'join')?.outcome).toMatchObject({ _tag: 'Failed' })
    }),
  ))
