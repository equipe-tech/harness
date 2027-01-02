import { expect, test } from 'bun:test'

import { planningOrigin } from '@harness/agent-loop/run-authority'
import { ResponseId, ToolCallId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { guardBoardRun } from './board-access.ts'
import { withTeam } from './team-board.fixture.ts'

const condition = { until: 'Ready' } as const

const response = (runId: RunId, toolCallId: ToolCallId) => {
  const responseId = ResponseId.make('waiting')

  const call = {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', toolCallId, name: 'wait_board', arguments: condition },
  } as const

  const end = {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  } as const

  return { call, end }
}

test('a lone Board wait parks across trailing assistant text and peer progress', () =>
  withTeam(({ board, source, store, plan, review, reservation }) =>
    Effect.gen(function* () {
      const wait = plan('listen')
      const { call, end } = response(wait.runId, wait.toolCallId)

      yield* store.appendBatch(source, [
        call,
        { ...call, item: { _tag: 'AssistantText', text: 'Waiting for the build.' } },
        {
          _tag: 'ThreadRequestProgress',
          request: reservation.inputId,
          targetRun: review('build').runId,
          status: 'running',
        },
      ])

      yield* board.parkBoard(wait, condition, end)

      expect((yield* store.read(source)).slice(-2)).toMatchObject([
        { _tag: 'ToolCallStarted', toolCallId: 'listen', boardWait: { until: 'Ready' } },
        end,
      ])
    }),
  ))

test('a settled sibling still prevents a Board wait in the same response', () =>
  withTeam(({ board, source, store, plan }) =>
    Effect.gen(function* () {
      const wait = plan('listen')
      const { call, end } = response(wait.runId, wait.toolCallId)
      const toolCallId = ToolCallId.make('read')

      yield* store.appendBatch(source, [
        { ...call, item: { _tag: 'ToolCall', toolCallId, name: 'board', arguments: {} } },
        {
          _tag: 'ToolCallFinished',
          runId: wait.runId,
          toolCallId,
          outcome: { _tag: 'Completed', content: '{}' },
        },
        call,
      ])

      expect(yield* Effect.flip(board.parkBoard(wait, condition, end))).toMatchObject({
        reason: 'InvalidInput',
      })
    }),
  ))

test('a closed response cannot register a late Board wait', () =>
  withTeam(({ board, source, store, plan }) =>
    Effect.gen(function* () {
      const wait = plan('listen')
      const { call, end } = response(wait.runId, wait.toolCallId)

      yield* store.appendBatch(source, [call, end])

      expect(yield* Effect.flip(board.parkBoard(wait, condition, end))).toMatchObject({
        reason: 'InvalidInput',
      })
    }),
  ))

test('a request closing across the wait boundary preserves authorization, unlike a subsequent stop', () =>
  withTeam(({ source, plan, reservation, sql, store }) =>
    Effect.gen(function* () {
      const { runId } = plan('listen')
      const events = yield* store.read(source)
      const latest = yield* Effect.fromNullishOr(events.at(-1))
      const origin = yield* Effect.fromNullishOr(planningOrigin(events, source, runId))

      const actor = {
        ...origin,
        runId,
        threadId: source,
        operation: 'wait',
        sequence: latest.sequence,
        work: () => Effect.die('Unexpected work check'),
      }

      yield* store.append(source, {
        _tag: 'ThreadRequestClosed',
        request: reservation.inputId,
        status: 'completed',
      })

      yield* guardBoardRun(sql, actor, true)

      expect((yield* Effect.flip(guardBoardRun(sql, actor))).reason).toBe('Denied')

      yield* store.append(source, { _tag: 'RunCancelled', runId })

      expect((yield* Effect.flip(guardBoardRun(sql, actor, true))).reason).toBe('Denied')
    }),
  ))
