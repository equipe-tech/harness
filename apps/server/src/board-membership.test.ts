import { expect, test } from 'bun:test'

import { roomInfo, turnOffRoom } from '@harness/agent-loop/room-posts'
import { roomsReady } from '@harness/agent-loop/room-schema'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'

import { boardAudience, openBoard } from './board-access.ts'
import { installBoardSchema } from './board-schema.ts'
import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { createThread } from './scenario.test-utils.ts'

const groupRoom = Effect.gen(function* () {
  const fixture = yield* deliveryRoom
  const { database, sql } = fixture
  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  yield* installBoardSchema(sql)

  return { ...fixture, catalog }
})

const boardRoom = Effect.gen(function* () {
  const fixture = yield* groupRoom
  const { sql, room, project, group, source } = fixture

  yield* sql`
    INSERT INTO team_boards (room, objective, project, group_id, origin, revision, slots)
    VALUES (${room}, 'build', ${project}, ${group}, ${source}, 7, 8)
  `

  return fixture
})

test('refuses creation and every existing route for moving a reader into a board group', () =>
  timed(
    Effect.gen(function* () {
      const { catalog, policy, sql, project, database, group, source, target } = yield* boardRoom
      const peer = yield* createThread(database, project)

      const create = catalog.create({
        cwd: '/checkout',
        project,
        group,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        systemPrompt: '',
      })

      expect(yield* Effect.flip(create)).toMatchObject({ operation: 'create' })

      const add = { action: 'add', threads: [peer], expectedGroup: null, group } as const

      const place = policy.place({
        project,
        group,
        anchor: source,
        side: 'Above',
        expectedMemberships: [{ thread: peer, group: null }],
      })

      const denied = { _tag: 'WorkspaceError' }

      expect(yield* Effect.flip(policy.group({ project, ...add }))).toMatchObject(denied)
      expect(yield* Effect.flip(policy.manageGroup(source, add))).toMatchObject(denied)
      expect(yield* Effect.flip(policy.started(source, peer))).toMatchObject(denied)
      expect(yield* Effect.flip(place)).toMatchObject(denied)

      expect(yield* sql`SELECT target FROM coordination_starts`).toEqual([])

      expect(yield* sql`SELECT id FROM threads ORDER BY id`.values).toEqual(
        [source, target, peer].sort().map((id) => [id]),
      )

      expect(yield* sql`SELECT thread_id FROM room_members ORDER BY thread_id`.values).toEqual(
        [source, target].sort().map((id) => [id]),
      )

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[7]])
    }),
  ))

test('checks effective project, promotion and restore without treating a rename as a departure', () =>
  timed(
    Effect.gen(function* () {
      const { sql, catalog, policy, project, group, source, target, database } = yield* boardRoom
      const worker = ThreadId.make('worker')
      const peer = yield* createThread(database, '/elsewhere')

      yield* catalog.prepareWorker(worker, source)

      yield* sql`UPDATE threads SET thread_group = (SELECT thread_group FROM threads WHERE id = ${source})
        WHERE id IN (${worker}, ${peer})`

      yield* sql`UPDATE threads SET project = ${project}, cwd = '/checkout' WHERE id = ${source}`

      yield* policy.group({ action: 'rename', project, group, name: 'Shipping' })

      for (const change of [
        sql`UPDATE threads SET coordinator = NULL WHERE id = ${worker}`,
        sql`UPDATE threads SET project = ${project} WHERE id = ${peer}`,
        sql`UPDATE threads SET cwd = ${project} WHERE id = ${peer}`,
        sql`UPDATE threads SET id = 'replacement' WHERE id = ${source}`,
        sql`UPDATE OR REPLACE threads SET id = ${source} WHERE id = ${peer}`,
      ]) {
        expect(yield* Effect.flip(change)).toMatchObject({ _tag: 'SqlError' })
      }

      yield* catalog.deletions.remove(peer, yield* catalog.deletions.snapshot(peer), null)

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[7]])

      yield* catalog.archives.archive(target, 10)

      expect(yield* Effect.result(catalog.archives.unarchive(target))).toMatchObject({
        _tag: 'Failure',
        failure: { operation: 'update' },
      })

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[8]])
      expect(yield* sql`SELECT thread_id FROM room_members`.values).toEqual([[source]])
    }),
  ))

test('a move suspends the departing owner, retires its invitations and leaves no reviewer', () =>
  timed(
    Effect.gen(function* () {
      const { sql, source, target, project, policy } = yield* boardRoom

      yield* sql`
        INSERT INTO board_reviewers (objective, criteria, reviewer, generation)
        VALUES ('build', 'The build passes', ${source}, 1)
      `

      yield* sql`
        INSERT INTO board_runs (thread_id, run_id, objective, input_id, revoked)
        VALUES (${source}, 'first', 'build', 'request', 0), (${target}, 'second', 'build', 'check', 0)
      `

      yield* sql`
        INSERT INTO board_invitations
          (objective, thread_id, input_id, source, source_sequence, target_sequence, retired)
        VALUES ('build', ${target}, 'out', ${source}, 1, 0, 0), ('build', ${source}, 'in', ${target}, 1, 0, 0)
      `

      const body = JSON.stringify({
        id: 'task',
        author: target,
        title: 'Build',
        expected: 'Artifact',
        needs: [],
        state: { _tag: 'Claimed', attempt: 'try', member: source, run: 'first' },
      })

      yield* sql`
        INSERT INTO board_tasks (id, objective, position, body, owner)
        VALUES ('task', 'build', 1, ${body}, ${source})
      `

      yield* policy.group({ action: 'create', project, threads: [source], name: 'New' })

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[8]])

      expect(yield* sql`SELECT criteria, reviewer, generation FROM board_reviewers`.values).toEqual(
        [['The build passes', null, 2]],
      )

      expect(yield* sql`SELECT run_id, revoked FROM board_runs ORDER BY run_id`.values).toEqual([
        ['first', 1],
        ['second', 0],
      ])

      expect(
        yield* sql`SELECT input_id, retired FROM board_invitations ORDER BY input_id`.values,
      ).toEqual([
        ['in', 1],
        ['out', 1],
      ])

      expect(
        yield* sql`
        SELECT owner, json_extract(body, '$.state._tag'), json_extract(body, '$.state.attempt'),
          json_extract(body, '$.state.member'), json_extract(body, '$.state.run') FROM board_tasks
      `.values,
      ).toEqual([[source, 'Suspended', 'try', source, 'first']])
    }),
  ))

test('reopening the catalog and store preserves existing posts and the board audience guard', () =>
  timed(
    Effect.gen(function* () {
      const { database, sql, project, group, room, source, policy, save } = yield* boardRoom

      yield* save('Existing')

      yield* Layer.build(threadCatalogLayer(database))

      yield* Layer.build(ThreadStore.sqlite(database))

      yield* installBoardSchema(sql)

      expect(yield* roomsReady(sql)).toBe(true)
      expect(yield* roomInfo(sql, { project, group })).toMatchObject({ room, total: 1 })

      yield* policy.group({ action: 'remove', project, group, threads: [source] })

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[8]])
    }),
  ))

test('keeps the room and the last group link even when the last coordinator is archived', () =>
  timed(
    Effect.gen(function* () {
      const { sql, policy, catalog, group, source, target, room, project, save } = yield* boardRoom
      const log = { group, room, sequence: 1 }

      yield* save('Keep')

      const ungroup = policy.group({
        project,
        group,
        action: 'ungroup',
        threads: [source, target],
        name: 'Build',
        deletesRooms: [log],
      })

      expect(yield* Effect.flip(ungroup)).toMatchObject({ _tag: 'WorkspaceError' })
      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[7]])

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      yield* catalog.archives.archive(source, 11)

      const remove = catalog.deletions.remove(
        source,
        yield* catalog.deletions.snapshot(source),
        null,
        [],
        log,
      )

      expect(yield* Effect.flip(remove)).toMatchObject({ operation: 'update' })

      expect(yield* Effect.flip(turnOffRoom(sql, { project, group, room }, 1))).toMatchObject({
        _tag: 'SqlError',
      })

      for (const change of [
        sql`UPDATE rooms SET id = 'new'`,
        sql`UPDATE rooms SET project = '/other'`,
        sql`UPDATE rooms SET group_id = 'new'`,
        sql`INSERT OR REPLACE INTO rooms (id, project, group_id, created_at)
          VALUES ('new', ${project}, ${group}, 2)`,
        sql`INSERT OR REPLACE INTO threads (id, cwd, model, thinking, speed, system_prompt)
          VALUES (${source}, ${project}, 'stub', 'low', 'standard', '')`,
        sql`UPDATE threads SET thread_group = NULL WHERE id = ${source}`,
      ]) {
        expect(yield* Effect.flip(change)).toMatchObject({ _tag: 'SqlError' })
      }

      expect(yield* roomInfo(sql, { project, group })).toMatchObject({ room, total: 1 })
      expect(yield* sql`SELECT id, archived_at FROM threads`.values).toEqual([[source, 11]])
      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[9]])
    }),
  ))

test('a Board of an earlier format is dropped, and its Room keeps the posts and opens a new one', () =>
  timed(
    Effect.gen(function* () {
      const { sql, project, group, room, source, store, save } = yield* boardRoom

      yield* save('Existing')

      yield* sql`CREATE TABLE board_objectives (id TEXT PRIMARY KEY, room TEXT, revision INTEGER)`

      yield* sql`CREATE TRIGGER board_earlier AFTER INSERT ON thread_events
        BEGIN UPDATE board_objectives SET revision = revision + 1; END`

      yield* installBoardSchema(sql)

      expect(
        yield* sql`SELECT name FROM sqlite_schema WHERE name IN ('board_objectives', 'board_earlier')`,
      ).toEqual([])

      expect(yield* sql`SELECT room FROM team_boards`).toEqual([])
      expect(yield* roomInfo(sql, { project, group })).toMatchObject({ room, total: 1 })

      yield* store.append(source, { _tag: 'RunEnded', runId: RunId.make('later') })

      yield* openBoard(sql, source, yield* boardAudience(sql, source), 8)

      yield* installBoardSchema(sql)

      expect(yield* sql`SELECT room, revision FROM team_boards`.values).toEqual([[room, 1]])
    }),
  ))

test('a room without a board still allows starts, restores, regrouping and closure', () =>
  timed(
    Effect.gen(function* () {
      const { sql, project, catalog, group, source, target, policy, database } = yield* groupRoom

      const peer = yield* createThread(database, project)

      yield* policy.started(source, peer)

      yield* catalog.archives.archive(target, 1)

      yield* catalog.archives.unarchive(target)

      yield* policy.group({ project, action: 'remove', group, threads: [source] })

      expect(yield* sql`SELECT thread_id FROM room_members ORDER BY thread_id`.values).toEqual(
        [target, peer].sort().map((id) => [id]),
      )

      yield* installBoardSchema(sql)

      yield* catalog.deletions.remove(peer, yield* catalog.deletions.snapshot(peer), null)

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      expect(yield* sql`SELECT id FROM threads`.values).toEqual([[source]])

      expect(yield* roomInfo(sql, { project, group })).toBeUndefined()
    }),
  ))
