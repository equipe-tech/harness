import { expect, test } from 'bun:test'

import { BoardReceipt } from '@harness/contracts/board'
import type { BoardExpansion, BoardStart } from '@harness/contracts/board'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Schema } from 'effect'

import { opening, proposed, turn } from './board-expansion.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import { pollUntil, resultOf, run, startedInput, tagged } from './scenario.test-utils.ts'
import { approveTeam, directedBoard } from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { completed, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const another: Turn = (request) =>
  turn('start_peers', 'another', {
    revision: receipt(completed(request, 'confirm')).revision,
    peers: [{ title: 'Writer', task: 'Update the guide', checkout: 'current' }],
  })(request)

test('an approved team starts a later batch within its limit without asking the user again', () =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(turn('start_peers', 'confirm', proposed), another)
      const { id, store, decide, provider } = server

      yield* decide('Start these peers')

      const history = yield* runsEnded(server, id, 1)
      const last = provider.requests.findLast(({ threadId }) => threadId === id)

      expect(last && resultOf(last, 'another')?.outcome).toMatchObject({ _tag: 'Completed' })
      expect(tagged(history, 'QuestionAsked')).toHaveLength(1)

      const settled = yield* pollUntil(
        store.read(id),
        (events) => tagged(events, 'ThreadRequestClosed').length === 3,
      )

      expect(tagged(settled, 'ThreadRequested').map(({ title }) => title)).toEqual([
        'Investigator',
        'Reviewer',
        'Writer',
      ])

      expect(tagged(settled, 'ThreadRequestClosed').map(({ status }) => status)).toEqual([
        'completed',
        'completed',
        'completed',
      ])
    }),
  ))

const peer = (name: string) =>
  ({ title: `Agent ${name}`, task: 'Help', checkout: 'current' }) as const

const batch = (revision: number, count: number, project: string, group: string) => {
  const numbers = Array.from({ length: count }, (_, index) => `${revision}-${index}`)

  const placement = (name: string) => ({
    target: ThreadId.make(`agent-${name}`),
    title: `Agent ${name}`,
    create: {
      inputId: InputId.make(`invitation:${name}`),
      project,
      group,
      text: 'Help',
      checkout: { _tag: 'Current' as const },
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    },
  })

  const [first = '', ...rest] = numbers
  const command: BoardStart = { revision, peers: [peer(first), ...rest.map(peer)] }

  const expansion: BoardExpansion = {
    command,
    placements: [placement(first), ...rest.map(placement)],
  }

  return { command, expansion }
}

const woken = (
  runId: RunId,
  grant: Partial<Extract<ThreadEventData, { _tag: 'InputQueued' }>>,
): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make(runId),
    text: '',
    delivery: 'FollowUp',
    continuation: true,
    background: [{ id: 7, status: 'completed' }],
    mentions: [],
    attachments: [],
    ...grant,
  },
  { _tag: 'InputAccepted', inputId: InputId.make(runId), runId },
]

test('one approval lasts across messages and wakes, and the ninth agent asks the user again', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* directedBoard
      const { board, store, source, project, group, plan, asSource } = team

      const start = (runId: RunId, revision: number, count: number) => {
        const { command, expansion } = batch(revision, count, project, group)
        const identity = { threadId: source, runId, toolCallId: ToolCallId.make('start') }

        return asSource(board.startPeers(identity, command, true, expansion)).pipe(
          Effect.match({ onFailure: ({ reason }) => reason, onSuccess: ({ _tag }) => _tag }),
        )
      }

      const first = plan('open').runId
      const ci = RunId.make('ci')
      const notice = RunId.make('notice')
      const second = RunId.make('second')

      yield* asSource(approveTeam(team, plan('open')))

      expect(yield* start(first, 1, 3)).toBe('Saved')

      yield* store.appendBatch(source, [ended(first), ...woken(ci, { mayCoordinate: true })])

      expect(yield* start(ci, 2, 4)).toBe('Saved')

      yield* store.appendBatch(source, [
        ended(ci),
        ...woken(notice, { mayNotify: true, mayUseBoard: true }),
      ])

      expect(yield* start(notice, 3, 1)).toBe('Denied')

      yield* store.appendBatch(source, [
        ended(notice),
        ...startedInput(InputId.make('again'), second),
      ])

      expect(yield* start(second, 3, 2)).toBe('Confirm')
      expect(yield* start(second, 3, 1)).toBe('Saved')
    }),
  ))
