import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { AttemptId, BoardReceipt } from '@harness/contracts/board'
import type { BoardAction } from '@harness/contracts/board'
import type { BoardTarget } from '@harness/contracts/board-view'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Schema, Stream } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { holdRead } from './held-read.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import type { Rooms } from './rooms.ts'
import { pollUntil, reply, run, threadProject } from './scenario.test-utils.ts'
import {
  approveTeam,
  directedBoard,
  planningServer,
  privateReference,
} from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { completed } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'
import { makeWorkspaceFeed } from './workspace-watch.ts'

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const gated =
  (gate: Deferred.Deferred<void>, next: Turn): Turn =>
  (request) =>
    Stream.unwrap(Effect.as(Deferred.await(gate), next(request)))

const claimCreated: Turn = (request) =>
  turn('work_board', 'claim', {
    revision: receipt(completed(request, 'create')).revision,
    action: { _tag: 'Claim' },
  })(request)

const openedBoard = Effect.gen(function* () {
  const team = yield* directedBoard
  const { asSource, board, group, plan, project, room, source, store, target } = team
  const { objective, revision } = yield* asSource(approveTeam(team, plan('open')))
  let current = revision

  const change = (action: BoardAction) =>
    asSource(board.mutate(plan('change-' + current), { revision: current, action })).pipe(
      Effect.tap((saved) =>
        Effect.sync(() => {
          current = saved.revision
        }),
      ),
      Effect.flatMap(({ task }) => Effect.fromNullishOr(task)),
    )

  const create = (title: string, fields: Partial<Extract<BoardAction, { _tag: 'Create' }>> = {}) =>
    change({ _tag: 'Create', title, expected: title + ' passes', needs: [], ...fields })

  const claim = Effect.suspend(() => change({ _tag: 'Claim' }))
  const finish = store.append(source, ended(plan('open').runId))
  const reader = { project, group, room, member: target }

  return { ...team, objective, source, change, create, claim, finish, reader }
})

const first = (rooms: Rooms['Service'], target: BoardTarget) =>
  rooms.watchBoard(target).pipe(Stream.runHead, Effect.flatMap(Effect.fromOption))

const pullUntil = Effect.fnUntraced(function* <A, E, R>(
  pull: Effect.Effect<ReadonlyArray<A>, E, R>,
  done: (frame: A) => boolean,
) {
  while (true) {
    const found = (yield* pull).find(done)

    if (found) {
      return found
    }
  }
})

test('an open Board follows the plan and its stopped owner without a new revision or private text', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const plan = yield* Deferred.make<void>()
      const end = yield* Deferred.make<void>()

      const { rooms, execution } = yield* planningServer(fixture, [
        turn('open_team', 'open', {}),
        gated(
          plan,
          turn('plan_board', 'create', {
            revision: 1,
            action: { _tag: 'Create', title: 'Reproduce', expected: 'Failure', needs: [] },
          }),
        ),
        claimCreated,
        gated(end, reply('Private answer.')),
      ])

      const workspace = yield* execution.changes.subscribeWorkspace(() => false, [])

      yield* execution.submit({
        id,
        inputId: InputId.make('form'),
        text: 'Plan the repair of ' + privateReference,
      })

      while (!rooms.summaries[0]?.board) {
        yield* workspace.take
      }

      const { board, project, group } = rooms.summaries[0]
      const { room, member } = board
      const pull = yield* Stream.toPull(rooms.watchBoard({ project, group, room, member }))
      const empty = yield* pull

      expect(member).toBe(id)
      expect(empty).toMatchObject([{ revision: 1, open: [], attention: [], origin: id }])
      expect(empty[0]).not.toHaveProperty('guarantee')

      yield* Deferred.succeed(plan, undefined)

      const working = yield* pullUntil(
        pull,
        (frame) => frame._tag === 'Opened' && frame.open[0]?.state._tag === 'Claimed',
      )

      expect(working).toMatchObject({
        revision: 3,
        open: [{ title: 'Reproduce', author: id, ready: false }],
        attention: [],
      })

      yield* Deferred.succeed(end, undefined)

      const halted = yield* pullUntil(
        pull,
        (frame) => frame._tag === 'Opened' && frame.open[0]?.stopped === 'Unexpected',
      )

      expect(halted).toMatchObject({
        revision: 3,
        open: [{ state: { _tag: 'Claimed', member: id } }],
        attention: [{ reason: 'Stopped', thread: id }],
      })

      expect(working).not.toHaveProperty('open.0.stopped')
      expect(JSON.stringify([empty, working, halted])).not.toContain(privateReference)
      expect(JSON.stringify(halted)).not.toContain('Private answer.')
    }),
  ))

test('the Board title comes from the origin while it is a member and from the group after that', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const { rooms, catalog } = yield* planningServer(team, [])
      const { finish, reader, source, sql } = team

      yield* finish

      yield* sql`UPDATE threads SET title=NULL WHERE id=${source}`

      expect(yield* first(rooms, reader)).toMatchObject({ title: 'Build' })

      yield* sql`UPDATE threads SET title='Import repair' WHERE id=${source}`

      expect(yield* first(rooms, reader)).toMatchObject({ title: 'Import repair' })

      yield* catalog.archives.archive(source, 1)

      expect(yield* first(rooms, reader)).toMatchObject({ title: 'Build' })
    }),
  ))

test('an open Board shows a new title of its origin without another change', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const { rooms, catalog, execution } = yield* planningServer(team, [])
      const pull = yield* Stream.toPull(rooms.watchBoard(team.reader))

      yield* catalog.organization.rename(team.source, 'First title')

      yield* pull

      yield* catalog.organization.rename(team.source, 'Import repair')

      execution.changes.publish(team.source, 'Interactive')

      yield* TestClock.adjust('300 millis')

      expect(yield* pull).toMatchObject([{ title: 'Import repair' }])
    }),
  ))

test('an open Board shows the automatic title of its origin when it arrives', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const named = yield* Deferred.make<void>()
      const working = yield* Deferred.make<void>()

      const { rooms, execution } = yield* planningServer(
        fixture,
        [turn('open_team', 'open', {}), () => hold(working)],
        true,
        () => Effect.as(Deferred.await(named), 'Import repair'),
      )

      yield* execution.submit({ id, inputId: InputId.make('form'), text: 'Repair the import' })

      yield* Deferred.await(working)

      const summary = yield* pollUntil(
        Effect.sync(() => rooms.summaries[0]),
        (found) => found?.board !== undefined,
      )

      const { board, project, group } = yield* Effect.fromNullishOr(summary)
      const { room, member } = yield* Effect.fromNullishOr(board)
      const pull = yield* Stream.toPull(rooms.watchBoard({ project, group, room, member }))

      expect(yield* pull).not.toMatchObject([{ title: 'Import repair' }])

      yield* Deferred.succeed(named, undefined)

      yield* pullUntil(pull, (frame) => frame._tag === 'Opened' && frame.title === 'Import repair')
    }),
  ))

test('open work comes first, and finished tasks follow by the order in which they ended', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const { change, create, objective, reader, source, sql } = team
      const older = yield* create('Older')
      const newer = yield* create('Newer')
      const next = yield* create('Next', { needs: [newer] })
      const spare = yield* create('Spare')

      yield* change({ _tag: 'Cancel', task: newer, reason: 'Merged', replacedBy: [spare] })

      yield* change({ _tag: 'Cancel', task: older, reason: 'Duplicate' })

      yield* change({ _tag: 'Edit', task: next, reason: 'Clearer', expected: 'Green build' })

      const { rooms } = yield* planningServer(team, [])

      expect(yield* first(rooms, { ...reader, task: next })).toMatchObject({
        open: [
          { id: next, ready: false },
          { id: spare, ready: true },
        ],
        finished: { tasks: [{ id: older }, { id: newer, state: { _tag: 'Cancelled' } }] },
        detail: {
          id: next,
          expected: 'Green build',
          needs: [{ id: spare, title: 'Spare', state: 'Open' }],
          lastEdit: { member: source, reason: 'Clearer' },
        },
      })

      expect(yield* first(rooms, { ...reader, task: older })).toMatchObject({
        detail: { id: older, outcome: { reason: 'Duplicate' } },
      })

      yield* sql`
        INSERT INTO board_tasks(id, objective, position, body, finished)
        SELECT 'done:'||value, ${objective}, 100+value, json_object(
          'id','done:'||value, 'author',${source}, 'title','Done '||value, 'expected','Done',
          'needs',json('[]'), 'state',json_object('_tag','Cancelled','reason','Done')
        ), 100+value
        FROM (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<30)
          SELECT value FROM n)
      `

      const frame = yield* first(rooms, reader)
      const finished = frame._tag === 'Opened' ? frame.finished : { tasks: [] }

      expect(finished.tasks.map(({ title }) => title)).toEqual(
        Array.from({ length: 20 }, (_, index) => 'Done ' + (30 - index)),
      )

      const rest = yield* rooms.finishedTasks({ ...reader, before: finished.before ?? 0 })

      expect(rest.tasks.map(({ title }) => title)).toEqual([
        ...Array.from({ length: 10 }, (_, index) => 'Done ' + (10 - index)),
        'Older',
        'Newer',
      ])

      expect(rest).not.toHaveProperty('before')
    }),
  ))

const filler = (length: number) => 'x'.repeat(length)

test.each([
  ['a short reason', 'Missing key', 'Missing key'],
  ['a reason at the limit', filler(200), filler(200)],
  ['a reason cut at an emoji', filler(197) + '👩‍🚀 waits', filler(197) + '…'],
  ['a reason cut at an accent', filler(198) + 'e\u0301 waits', filler(198) + '…'],
])('a blocked task shows %s, and its detail has the whole text', (_, reason, shown) =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const { change, create, reader, source, sql } = team
      const task = yield* create('Deploy')

      yield* team.claim

      const [claimed] = yield* sql<{ readonly attempt: string }>`
        SELECT json_extract(body, '$.state.attempt') AS attempt FROM board_tasks WHERE id=${task}
      `

      yield* change({
        _tag: 'Block',
        task,
        attempt: AttemptId.make(claimed?.attempt ?? ''),
        reason,
      })

      const { rooms } = yield* planningServer(team, [])

      expect(yield* first(rooms, { ...reader, task })).toMatchObject({
        open: [{ state: { _tag: 'Blocked', member: source, reason: shown } }],
        detail: { outcome: { reason } },
      })
    }),
  ),
)

test('a guarantee without a reviewer asks for attention, and nothing else does', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard

      const {
        change,
        create,
        finish,
        objective,
        reader,
        room,
        project,
        group,
        source,
        sql,
        target,
      } = team

      yield* create('Build')

      yield* change({ _tag: 'Create', title: 'Docs', expected: 'Guide', needs: [] })

      yield* sql`
        INSERT INTO board_reviewers(objective, criteria, reviewer, generation)
        VALUES (${objective}, 'The build passes', ${source}, 1)
      `

      yield* finish

      const { rooms, catalog } = yield* planningServer(team, [])

      expect(rooms.summaries).toMatchObject([{ board: { room, attention: [] } }])

      expect(yield* first(rooms, reader)).toMatchObject({
        guarantee: { criteria: 'The build passes', reviewer: source, status: 'Working' },
      })

      yield* catalog.archives.archive(source, 1)

      yield* rooms.refresh

      const attention = [{ reason: 'Reviewer' }] as const

      expect(rooms.summaries).toEqual([
        { project, group, board: { room, member: target, attention } },
      ])

      expect(yield* first(rooms, reader)).toMatchObject({
        attention,
        guarantee: { reviewer: null },
      })
    }),
  ))

test('the sidebar marks a stopped owner from the channel alone', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const { claim, create, finish, source } = team

      yield* create('Import')

      yield* claim

      const { rooms, execution } = yield* planningServer(team, [])
      let offline = false

      const feed = yield* makeWorkspaceFeed(
        {
          readWorkspace: () =>
            offline
              ? Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
              : Effect.succeed({ preview: false, threads: [] }),
        },
        execution.changes,
        rooms,
      )

      const pull = yield* Stream.toPull(feed.watch)

      expect((yield* pull)[0].rooms?.[0]?.board?.attention).toEqual([])

      offline = true

      yield* finish

      execution.changes.publishBoard({ thread: source })

      yield* TestClock.adjust('300 millis')

      expect((yield* pull)[0].rooms?.[0]?.board?.attention).toEqual([
        { reason: 'Stopped', thread: source },
      ])
    }),
  ))

test('the sidebar marks an owner that claims and stops while the channels reload', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const { database, source } = team

      yield* team.create('Import')

      yield* Effect.gen(function* () {
        const { rooms, execution } = yield* planningServer(team, [])

        yield* team.claim

        const reload = yield* holdRead('SELECT task, stop', rooms.refresh)

        yield* team.finish

        execution.changes.publishBoard({ thread: source })

        yield* TestClock.adjust('300 millis')

        yield* reload.release

        yield* reload.result

        yield* TestClock.adjust('300 millis')

        yield* TestClock.withLive(
          pollUntil(
            Effect.sync(() => rooms.summaries[0]?.board?.attention),
            (attention) => attention?.length === 1,
          ).pipe(Effect.timeoutOption('2 seconds')),
        )

        expect(rooms.summaries[0]?.board?.attention).toEqual([
          { reason: 'Stopped', thread: source },
        ])
      }).pipe(Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))

test('activity of a thread that owns no task rereads no Board', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const reads: Array<string> = []

      yield* team.create('Import')

      yield* team.claim

      const observe: Statement.Transformer = (statement) => {
        const [text] = statement.compile()

        if (text.includes('body AS task') || text.includes('AS unreviewed')) {
          reads.push(text)
        }

        return Effect.succeed(statement)
      }

      yield* Effect.gen(function* () {
        const { rooms, execution } = yield* planningServer(team, [])
        const pull = yield* Stream.toPull(rooms.watchBoard(team.reader))

        yield* pull

        yield* Effect.forkChild(pull, { startImmediately: true })

        reads.length = 0

        execution.changes.publishBoard({ thread: team.target })

        yield* TestClock.adjust('500 millis')

        expect(reads).toEqual([])

        execution.changes.publishBoard({ thread: team.source })

        yield* TestClock.adjust('500 millis')

        expect(reads).not.toEqual([])
      }).pipe(Effect.provideService(Statement.CurrentTransformer, observe))
    }),
  ))

test('only a current member of the exact group opens the Board, and never while planning is off', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedBoard
      const { reader, project, group } = team
      const off = { _tag: 'Off' as const }

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { rooms } = yield* planningServer(team, [])
          const stranger = { ...reader, member: ThreadId.make('stranger') }

          expect(yield* first(rooms, stranger)).toEqual(off)
          expect(yield* first(rooms, { ...reader, project: '/another' })).toEqual(off)
          expect(yield* first(rooms, { ...reader, group: 'another' })).toEqual(off)

          expect(
            yield* Effect.flip(rooms.finishedTasks({ ...stranger, before: 100 })),
          ).toMatchObject({ reason: 'NotMember' })
        }),
      )

      const { rooms } = yield* planningServer(team, [], false)

      expect(rooms.summaries).toEqual([{ project, group }])
      expect(yield* first(rooms, reader)).toEqual(off)
    }),
  ))
