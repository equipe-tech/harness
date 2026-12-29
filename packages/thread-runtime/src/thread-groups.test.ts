import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { makeCoordination } from './coordination.ts'
import { threadCatalogLayer } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

const project = '/project'
const newer = '{"id":"api","name":"API","icon":"bolt"}'
const older = '{"id":"api","name":"API"}'

const split = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject
  const { origin: _, ...settings } = thread

  const create = (id: string) => catalog.create({ ...settings, startId: ThreadId.make(id) })

  const first = yield* create('a')
  const second = yield* create('b')
  const other = yield* create('c')

  const save = (id: ThreadId, group: string | null) =>
    Effect.sync(() => {
      using db = new Database(filename)

      db.run('UPDATE threads SET thread_group = ? WHERE id = ?', [group, id])
    })

  const stored = Effect.sync(() => {
    using db = new Database(filename)

    return db
      .query<{ readonly thread_group: string | null }, []>(
        'SELECT thread_group FROM threads ORDER BY id',
      )
      .all()
      .map(({ thread_group }) => thread_group)
  })

  yield* save(first, newer)

  yield* save(second, older)

  return { filename, first, second, other, save, stored, coordination: makeCoordination(filename) }
})

const run = <A, E>(effect: Effect.Effect<A, E, never>) =>
  effect.pipe(Effect.timeout('30 seconds'), Effect.runPromise)

test('reads one group with its icon when an older build added a member without it', () =>
  run(
    Effect.gen(function* () {
      const { coordination, first, second, save } = yield* split

      expect((yield* coordination.get(project)).groups).toEqual([
        { id: 'api', name: 'API', icon: 'bolt', threads: [first, second] },
      ])

      yield* save(second, '{"id":"api","name":"Client"}')

      expect((yield* coordination.get(project)).groups).toEqual([
        { id: 'api', name: 'Client', icon: 'bolt', threads: [first, second] },
      ])
    }).pipe(Effect.scoped),
  ))

test.each([
  [
    'rename',
    { action: 'rename', expectedName: 'API', name: 'Client' },
    [
      '{"id":"api","name":"Client","icon":"bolt"}',
      '{"id":"api","name":"Client","icon":"bolt"}',
      null,
    ],
  ],
  [
    'add',
    { action: 'add', threads: [ThreadId.make('c')], expectedGroup: null },
    [newer, newer, newer],
  ],
  ['remove', { action: 'remove', threads: [ThreadId.make('a')] }, [null, newer, null]],
  [
    'ungroup',
    { action: 'ungroup', name: 'API', threads: [ThreadId.make('a'), ThreadId.make('b')] },
    [null, null, null],
  ],
] as const)('%s reaches every member of a split group and heals its metadata', (_, input, rows) =>
  run(
    Effect.gen(function* () {
      const { coordination, stored } = yield* split

      yield* coordination.group({ project, group: 'api', ...input })

      expect(yield* stored).toEqual([...rows])
    }).pipe(Effect.scoped),
  ),
)

test('saves an icon that an older build does not know outside the field that it reads', () =>
  run(
    Effect.gen(function* () {
      const { coordination, stored } = yield* split
      const rename = { project, group: 'api', action: 'rename' } as const
      const rocket = { glyph: 'rocket', color: 'blue' }

      yield* coordination.group({ ...rename, look: rocket, expectedLook: { glyph: 'bolt' } })

      const saved = '{"id":"api","name":"API","look":{"glyph":"rocket","color":"blue"}}'

      expect(yield* stored).toEqual([saved, saved, null])

      expect(
        yield* Effect.flip(
          coordination.group({ ...rename, look: null, expectedLook: { glyph: 'bolt' } }),
        ),
      ).toMatchObject({ reason: 'InvalidSettings' })

      yield* coordination.group({ ...rename, look: { glyph: 'bolt', color: 'red' } })

      const colored =
        '{"id":"api","name":"API","icon":"bolt","look":{"glyph":"bolt","color":"red"}}'

      expect(yield* stored).toEqual([colored, colored, null])

      expect(
        yield* Effect.flip(
          coordination.group({ ...rename, icon: 'package', expectedIcon: 'bolt' }),
        ),
      ).toMatchObject({ reason: 'InvalidSettings' })

      yield* coordination.group({ ...rename, name: 'API' })

      expect(yield* stored).toEqual([colored, colored, null])

      yield* coordination.group({ ...rename, look: { glyph: 'bolt' } })

      expect(yield* stored).toEqual([newer, newer, null])
    }).pipe(Effect.scoped),
  ))

test('restores the look and the new name after an older build rewrites one member', () =>
  run(
    Effect.gen(function* () {
      const { coordination, first, second, save } = yield* split
      const look = { glyph: 'bolt', color: 'red' }

      yield* save(first, JSON.stringify({ id: 'api', name: 'API', icon: 'bolt', look }))

      yield* save(second, '{"id":"api","name":"Client","icon":"bolt"}')

      expect((yield* coordination.get(project)).groups).toEqual([
        { id: 'api', name: 'Client', icon: 'bolt', look, threads: [first, second] },
      ])
    }).pipe(Effect.scoped),
  ))

test('moving the only member with the icon keeps it on the group left behind', () =>
  run(
    Effect.gen(function* () {
      const { coordination, first, second } = yield* split

      const { groups } = yield* coordination.group({
        project,
        action: 'create',
        name: 'Web',
        threads: [first],
      })

      expect(groups).toEqual([
        { id: 'api', name: 'API', icon: 'bolt', threads: [second] },
        { id: expect.any(String), name: 'Web', threads: [first] },
      ])
    }).pipe(Effect.scoped),
  ))

test('opening the catalog heals saved rows before the workspace reads them', () =>
  run(
    Effect.gen(function* () {
      const { filename, stored } = yield* split

      yield* Layer.build(threadCatalogLayer(filename))

      expect(yield* stored).toEqual([newer, newer, null])
    }).pipe(Effect.provide(BunFileSystem.layer), Effect.scoped),
  ))
