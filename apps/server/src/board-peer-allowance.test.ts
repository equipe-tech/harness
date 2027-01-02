import { expect, test } from 'bun:test'

import type { BoardExpansion, BoardStart } from '@harness/contracts/board'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { opening, proposed, turn } from './board-expansion.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import { pollUntil, resultOf, run, startedInput, tagged } from './scenario.test-utils.ts'
import { approveProposal, approveTeam, directedBoard } from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { runsEnded } from './thread-requests.fixture.ts'

const another = turn('start_peers', 'another', {
  peers: [{ title: 'Writer', task: 'Update the guide', checkout: 'current' }],
})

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

const batch = (label: string, count: number, project: string, group: string) => {
  const numbers = Array.from({ length: count }, (_, index) => `${label}-${index}`)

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
  const command: BoardStart = { peers: [peer(first), ...rest.map(peer)] }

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

      const start = (runId: RunId, count: number) => {
        const { command, expansion } = batch(runId, count, project, group)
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

      expect(yield* start(first, 3)).toBe('Saved')

      yield* store.appendBatch(source, [ended(first), ...woken(ci, { mayCoordinate: true })])

      expect(yield* start(ci, 4)).toBe('Saved')

      yield* store.appendBatch(source, [
        ended(ci),
        ...woken(notice, { mayNotify: true, mayUseBoard: true }),
      ])

      expect(yield* start(notice, 1)).toBe('Denied')

      yield* store.appendBatch(source, [
        ended(notice),
        ...startedInput(InputId.make('again'), second),
      ])

      expect(yield* start(second, 2)).toBe('Confirm')
      expect(yield* start(second, 1)).toBe('Saved')
    }),
  ))

test('a new approval sets what the group can still start instead of adding to what was left', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* directedBoard
      const { board, project, group, plan, asSource, sql } = team
      const slots = sql`SELECT slots FROM team_boards`.values

      const start = (name: string, count: number) => {
        const { command, expansion } = batch(name, count, project, group)

        return asSource(board.startPeers(plan(name), command, true, expansion))
      }

      yield* asSource(approveTeam(team, plan('open')))

      expect(yield* start('first', 5)).toMatchObject({ _tag: 'Saved' })
      expect(yield* slots).toEqual([[3]])

      const asked = yield* start('ask', 4)

      if (asked._tag !== 'Confirm') {
        return yield* Effect.die('Expected a question')
      }

      yield* approveProposal(team, plan('ask'), asked, 'Start these peers')

      expect(yield* start('approved', 4)).toMatchObject({ _tag: 'Saved' })
      expect(yield* slots).toEqual([[4]])
    }),
  ))

test('each approval allows the number that it names and no more', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* directedBoard
      const { board, project, group, plan, asSource, sql } = team
      const slots = sql`SELECT slots FROM team_boards`.values

      const start = (name: string, count: number, limit?: number) => {
        const { command, expansion } = batch(name, count, project, group)
        const limited = { ...command, ...(limit && { limit }) }

        return asSource(
          board.startPeers(plan(name), limited, true, { ...expansion, command: limited }),
        )
      }

      yield* asSource(approveTeam(team, plan('open')))

      expect(yield* start('first', 2, 3)).toMatchObject({ _tag: 'Saved' })
      expect(yield* slots).toEqual([[1]])

      const asked = yield* start('more', 2, 3)

      if (asked._tag !== 'Confirm') {
        return yield* Effect.die('Expected a question')
      }

      expect(asked.proposal).toMatchObject({ _tag: 'Peers', limit: 3 })

      yield* approveProposal(team, plan('more'), asked, 'Start these peers')

      expect(yield* start('approved', 2, 8)).toMatchObject({ _tag: 'Saved' })
      expect(yield* slots).toEqual([[1]])

      expect(yield* Effect.flip(start('impossible', 3, 2))).toMatchObject({
        reason: 'InvalidInput',
      })
    }),
  ))

test('a batch that could not start can be tried again in the same run', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* directedBoard
      const { board, project, group, plan, asSource, source, store } = team

      const start = (name: string) => {
        const { command } = batch('same', 1, project, group)
        const { expansion } = batch(name, 1, project, group)

        return asSource(board.startPeers(plan(name), command, true, { ...expansion, command }))
      }

      yield* asSource(approveTeam(team, plan('open')))

      const first = yield* start('first')

      expect(yield* Effect.flip(start('again'))).toMatchObject({ reason: 'AlreadyStarted' })

      if (first._tag !== 'Saved') {
        return yield* Effect.die('Expected a start')
      }

      const { request } = first.dispatches[0].intent

      yield* store.append(source, {
        _tag: 'ThreadRequestClosed',
        request,
        status: 'failed',
      })

      expect(yield* start('again')).toMatchObject({ _tag: 'Saved' })
    }),
  ))
