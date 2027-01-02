import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { recoverCells, recoveryEvents } from '@harness/agent-loop/thread-projections'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import { BoardPage, BoardReceipt } from '@harness/contracts/board'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reply, run, tagged, threadProject, startedInput } from './scenario.test-utils.ts'
import { planningServer, withTeam } from './team-board.fixture.ts'
import type { reservedBoard } from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { completed, runsEnded } from './thread-requests.fixture.ts'

const create = { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] } as const
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const page = Schema.decodeUnknownSync(Schema.fromJsonString(BoardPage))

test('the live Board never commits a result alongside a delegation staged in the same response', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture

      const server = yield* planningServer(fixture, [
        () => Stream.make(toolCall('open_team', 'open', {}), responseEnded('ToolUse')),
        () =>
          Stream.make(
            toolCall('plan_board', 'create', { revision: 1, action: create }),
            responseEnded('ToolUse'),
          ),
        () =>
          Stream.make(
            toolCall('work_board', 'claim', { revision: 2, action: { _tag: 'Claim' } }),
            responseEnded('ToolUse'),
          ),
        (request) => {
          const { task, attempt } = receipt(completed(request, 'claim'))

          return Stream.make(
            toolCall('delegate', 'worker', { task: 'Update the build.' }),
            toolCall('work_board', 'complete', {
              revision: 3,
              action: {
                _tag: 'Complete',
                task: task ?? '',
                attempt: attempt ?? '',
                result: 'Built',
                evidence: 'Artifact',
              },
            }),
            responseEnded('ToolUse'),
          )
        },
        () => Stream.make(toolCall('board', 'check'), responseEnded('ToolUse')),
        reply('Waiting.'),
      ])

      yield* server.execution.submit({ id, inputId: InputId.make('plan'), text: 'Build it.' })

      const events = yield* runsEnded(server, id, 1)

      expect(tagged(events, 'TaskDelegated')).toMatchObject([{ toolCallId: 'worker' }])

      expect(
        tagged(events, 'ToolCallFinished').find((event) => event.toolCallId === 'complete')
          ?.outcome,
      ).toMatchObject({ _tag: 'Failed' })

      const last = yield* Effect.fromNullishOr(server.provider.requests.at(-1))

      expect(page(completed(last, 'check'))).toMatchObject({
        revision: 3,
        ready: [],
        tasks: [{ state: { _tag: 'Claimed' } }],
      })
    }),
  ))

test.each(['staged worker', 'yielded cell'])(
  'the Board writer holds a claim across a %s until its receipt arrives',
  (kind) =>
    withTeam(({ board, plan, source, store, reservation }) =>
      Effect.gen(function* () {
        const { objective, revision } = reservation
        const { runId } = plan('release')
        const cellId = CellId.make('patch')
        const toolCallId = ToolCallId.make('pending')

        yield* board.mutate(plan('create'), { objective, revision, action: create })

        const claimed = yield* board.mutate(plan('claim'), {
          objective,
          revision: 3,
          action: { _tag: 'Claim' },
        })

        const task = yield* Effect.fromNullishOr(claimed.task)
        const attempt = yield* Effect.fromNullishOr(claimed.attempt)

        const args = { revision: 4, action: { _tag: 'Release', task, attempt } }
        const release = board.planning(plan('release'), args, true)

        const worker = kind === 'staged worker'

        yield* store.appendBatch(
          source,
          worker
            ? [
                {
                  _tag: 'ItemCompleted',
                  runId,
                  responseId: ResponseId.make('response'),
                  item: {
                    _tag: 'ToolCall',
                    name: 'delegate',
                    arguments: { task: 'Make the patch.' },
                    toolCallId,
                  },
                },
              ]
            : [
                { _tag: 'CellStarted', runId, toolCallId, cellId },
                {
                  _tag: 'ToolCallFinished',
                  runId,
                  toolCallId,
                  cellDelivery: { cellId, status: 'Yielded' },
                  outcome: { _tag: 'Completed', content: 'Yielded' },
                },
              ],
        )

        expect(yield* Effect.flip(release)).toMatchObject({ reason: 'Busy' })

        expect(yield* board.read(plan('check'), objective)).toMatchObject({
          revision: 4,
          tasks: [{ id: task, state: { _tag: 'Claimed', attempt } }],
        })

        yield* store.appendBatch(
          source,
          worker
            ? [
                {
                  _tag: 'ToolCallFinished',
                  runId,
                  toolCallId,
                  outcome: { _tag: 'Failed', message: 'Not delegated' },
                },
              ]
            : [
                { _tag: 'CellEnded', runId, cellId, status: 'Completed' },
                {
                  _tag: 'ToolCallFinished',
                  runId,
                  toolCallId: ToolCallId.make('collect'),
                  cellDelivery: { cellId, status: 'Collected' },
                  outcome: { _tag: 'Completed', content: 'Done' },
                },
              ],
        )

        yield* store.append(source, {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('settle'),
          item: {
            _tag: 'ToolCall',
            name: 'work_board',
            arguments: args,
            toolCallId: plan('release').toolCallId,
          },
        })

        expect(yield* release).toMatchObject({ revision: 5, task })
      }),
    ),
)

const recoveredCommand = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  source: ThreadId,
  runId: RunId,
  name: string,
  args: Schema.Json,
) {
  const cellId = CellId.make('interrupted')
  const toolCallId = ToolCallId.make('nested')

  yield* store.appendBatch(source, [
    { _tag: 'CellStarted', runId, toolCallId: ToolCallId.make('script'), cellId },
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId,
      nested: { cellId, line: 1, name, arguments: args },
    },
  ])

  const before = yield* store.read(source)

  yield* store.appendBatch(source, [...recoveryEvents(before), ...recoverCells(before)])
})

const claimBeforeRestart = Effect.fnUntraced(function* ({
  board,
  plan,
  reservation,
}: Effect.Success<typeof reservedBoard>) {
  const { objective, revision } = reservation
  const { runId } = plan('claim')

  yield* board.mutate(plan('create'), { objective, revision, action: create })

  const claim = yield* board.mutate(plan('claim'), {
    objective,
    revision: 3,
    action: { _tag: 'Claim' },
  })

  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  return { objective, runId, attempt, task }
})

test('a saved watch does not hold the completion of the claim', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, source, sql } = team
      const { runId, attempt, task } = yield* claimBeforeRestart(team)

      expect(
        yield* savedWatches(sql).save({
          threadId: source,
          runId,
          id: 901,
          name: 'Check build',
          watch: {
            target: { kind: 'check', command: 'true', interval: 60 },
            startedAt: 1,
            deadline: 4_000_000_000_000,
          },
        }),
      ).toBe(true)

      const action = { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Artifact' }

      expect(yield* board.planning(plan('finish'), { revision: 4, action }, true)).toMatchObject({
        revision: 5,
        task,
      })
    }),
  ))

const held = {
  _tag: 'Failure',
  failure: { reason: 'Uncertain', work: ['exec_command call, interrupted by a restart'] },
}

const complete = { _tag: 'Success', success: { revision: 5 } }

test.each([
  { case: 'shell launch', name: 'exec_command', args: { cmd: 'bun run build' }, result: held },
  {
    case: 'background launch',
    name: 'background_command',
    args: { action: 'start', command: 'bun run build' },
    result: {
      _tag: 'Failure',
      failure: { reason: 'Uncertain', work: ['background_command call, interrupted by a restart'] },
    },
  },
  {
    case: 'background listing',
    name: 'background_command',
    args: { action: 'list' },
    result: complete,
  },
  { case: 'read', name: 'read', args: { path: 'README.md' }, result: complete },
])(
  'recovery before the first session receipt checks the interrupted operation: $case',
  ({ name, args, result }) =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { board, plan, source, store } = team
        const { runId, attempt, task } = yield* claimBeforeRestart(team)

        yield* recoveredCommand(store, source, runId, name, args)

        const completion = board.planning(
          plan('finish'),
          {
            revision: 4,
            action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Artifact' },
          },
          true,
        )

        expect(yield* Effect.result(completion)).toMatchObject(result)
      }),
    ),
)

test('a worker run ending after a lost pre-session command cannot release the parent claim', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, source, store } = team
      const { objective, runId, attempt, task } = yield* claimBeforeRestart(team)
      const worker = ThreadId.make('compiler')
      const workerRun = RunId.make('worker')
      const toolCallId = ToolCallId.make('build')

      yield* store.append(source, {
        _tag: 'TaskDelegated',
        runId,
        worker,
        toolCallId,
        task: 'Compile',
      })

      yield* store.appendBatch(worker, startedInput(InputId.make('task:build'), workerRun))

      yield* recoveredCommand(store, worker, workerRun, 'exec_command', { cmd: 'bun run build' })

      yield* store.append(worker, ended(workerRun))

      yield* store.appendBatch(source, [
        { _tag: 'TaskFinished', runId, toolCallId },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId,
          outcome: { _tag: 'Completed', content: 'Worker stopped' },
        },
      ])

      const release = board.planning(
        plan('release'),
        { revision: 4, action: { _tag: 'Release', task, attempt } },
        true,
      )

      expect(yield* Effect.flip(release)).toMatchObject({
        reason: 'Uncertain',
        work: ['exec_command call, interrupted by a restart, in worker "compiler"'],
      })

      expect(yield* board.read(plan('inspect'), objective)).toMatchObject({
        revision: 4,
        ready: [],
        tasks: [{ id: task, state: { _tag: 'Claimed', attempt } }],
      })
    }),
  ))
