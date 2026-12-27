import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import { Effect } from 'effect'

import { makeCoordination } from './coordination.ts'
import { run } from './thread-lifecycle.fixture.ts'
import { startProject } from './thread-starts.fixture.ts'

const project = '/project'
const api = { id: 'api', name: 'API' }

const placed = (saved: Readonly<Record<string, number>>) =>
  Effect.gen(function* () {
    const { catalog, filename, thread } = yield* startProject
    const { origin: _, ...settings } = thread
    const coordination = makeCoordination(filename)

    for (const id of Object.keys(saved)) {
      yield* catalog.create({ ...settings, startId: ThreadId.make(id) })
    }

    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (open) => Effect.sync(() => open.close()),
    )

    for (const [id, position] of Object.entries(saved)) {
      db.run('UPDATE threads SET position = ? WHERE id = ?', [position, id])
    }

    const rows = () =>
      db
        .query<{ id: string; position: number; groupId: string | null }, []>(
          `SELECT id, position, json_extract(thread_group, '$.id') AS groupId FROM threads
          WHERE coordinator IS NULL ORDER BY COALESCE(position, 0) DESC, COALESCE(project, cwd), id`,
        )
        .all()

    return {
      db,
      catalog,
      rows,
      order: () => rows().map(({ id }) => id),
      place: (
        ids: ReadonlyArray<string>,
        side: PlacementSide,
        anchor: string,
        {
          from = null,
          group,
        }: { readonly from?: string | null; readonly group?: string | null } = {},
      ) =>
        coordination.place({
          project,
          expectedMemberships: ids.map((id) => ({ thread: ThreadId.make(id), group: from })),
          anchor: ThreadId.make(anchor),
          side,
          ...(group !== undefined && { group }),
        }),
    }
  })

test('places threads next to the anchor in their listed order and writes only the moved rows', () =>
  run(
    Effect.gen(function* () {
      const { order, place, rows } = yield* placed({ a: 5000, b: 4000, c: 3000, d: 2000 })

      const reply = yield* place(['d', 'c'], 'Below', 'a')

      expect(order()).toEqual(['a', 'c', 'd', 'b'])

      const saved = new Map(rows().map(({ id, position }) => [id, position]))

      expect(new Map(reply.map(({ thread, position }) => [String(thread), position]))).toEqual(
        new Map([
          ['c', saved.get('c') ?? 0],
          ['d', saved.get('d') ?? 0],
        ]),
      )

      expect([saved.get('a'), saved.get('b')]).toEqual([5000, 4000])

      yield* place(['b'], 'Above', 'a')

      expect(order()).toEqual(['b', 'a', 'c', 'd'])

      yield* place(['a'], 'Below', 'd')

      expect(order()).toEqual(['b', 'c', 'd', 'a'])
    }),
  ))

test('keeps the order through many placements at the same point', () =>
  run(
    Effect.gen(function* () {
      const { order, place } = yield* placed({ top: 4001, x: 4000.5, y: 4000, low: 3999.999 })

      for (let round = 0; round < 60; round++) {
        const [moved, anchor] = round % 2 === 0 ? ['y', 'x'] : ['x', 'y']

        yield* place([moved], 'Above', anchor)

        expect(order()).toEqual(['top', moved, anchor, 'low'])
      }
    }),
  ))

test('separates threads that share a position', () =>
  run(
    Effect.gen(function* () {
      const { order, place } = yield* placed({ a: 10, b: 10, c: 10, d: 10 })

      yield* place(['d'], 'Below', 'a')

      expect(order()).toEqual(['a', 'd', 'b', 'c'])

      yield* place(['c'], 'Above', 'b')

      expect(order()).toEqual(['a', 'd', 'c', 'b'])
    }),
  ))

test('places a thread that has no position yet', () =>
  run(
    Effect.gen(function* () {
      const { db, order, place } = yield* placed({ a: 10, b: 9, c: 8 })

      db.run("UPDATE threads SET position = NULL WHERE id IN ('b', 'c')")

      yield* place(['a'], 'Below', 'b')

      expect(order()).toEqual(['b', 'a', 'c'])

      db.run("UPDATE threads SET position = CASE id WHEN 'a' THEN 10 WHEN 'b' THEN 20 END")

      yield* place(['b'], 'Below', 'a')

      expect(order()).toEqual(['a', 'b', 'c'])
    }),
  ))

test('makes room between threads of different projects', () =>
  run(
    Effect.gen(function* () {
      const { db, order, place } = yield* placed({ a: 40, b: 30, other: 39.9999 })

      db.run("UPDATE threads SET project = '/other' WHERE id = 'other'")

      yield* place(['b'], 'Below', 'a')

      expect(order()).toEqual(['a', 'b', 'other'])
    }),
  ))

test('joins the group of the anchor and takes its place in one write', () =>
  run(
    Effect.gen(function* () {
      const { db, place, rows } = yield* placed({ a: 40, b: 30, c: 20 })

      db.run("UPDATE threads SET thread_group = ? WHERE id IN ('a', 'b')", [JSON.stringify(api)])

      const refused = [
        yield* Effect.flip(place(['c'], 'Below', 'a', { group: null })),
        yield* Effect.flip(place(['c'], 'Below', 'a', { from: 'api', group: 'api' })),
        yield* Effect.flip(place(['a'], 'Below', 'a', { from: 'api' })),
        yield* Effect.flip(place(['c'], 'Below', 'missing')),
        yield* Effect.flip(place([], 'Below', 'a')),
      ]

      expect(refused.map(({ reason }) => reason)).toEqual(refused.map(() => 'InvalidSettings'))

      expect(rows().map(({ id, position }) => [id, position])).toEqual([
        ['a', 40],
        ['b', 30],
        ['c', 20],
      ])

      yield* place(['c'], 'Below', 'a', { group: 'api' })

      expect(rows().map(({ id, groupId }) => [id, groupId])).toEqual([
        ['a', 'api'],
        ['c', 'api'],
        ['b', 'api'],
      ])

      yield* place(['b'], 'Above', 'a', { from: 'api' })

      expect(rows().map(({ id, groupId }) => [id, groupId])).toEqual([
        ['b', 'api'],
        ['a', 'api'],
        ['c', 'api'],
      ])
    }),
  ))
