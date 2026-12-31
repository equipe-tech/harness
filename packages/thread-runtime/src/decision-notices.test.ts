import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import type {
  DecisionProposal,
  DecisionScope,
  DecisionUpdate,
} from '@harness/contracts/project-decisions'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { readThreadMemory } from './memory-reader.ts'
import { accepted, ended, fixture, queued, run } from './thread-lifecycle.fixture.ts'
import { setCollaboration } from './thread-starts.fixture.ts'

const project = '/project'
const observer = { enabled: true, model: 'observer', thinking: 'low' }
const settings = { model: 'writer', thinking: 'low', speed: 'standard', systemPrompt: '' } as const
const text = { choice: 'Round once', instead: null, why: null }
const replacement = { ...text, choice: 'Round each subtotal' }
const second = { ...text, choice: 'Use metric units' }
const retire = { _tag: 'Retire', number: 1 } as const
const replace = { _tag: 'Replace', number: 1, text: replacement } as const

type Draft = Omit<DecisionProposal, 'source' | 'quote'>

const noticeFixture = Effect.gen(function* () {
  const { catalog, filename, id, peer, store } = yield* fixture
  const { decisions } = catalog
  const origin = { project, thread: id }
  const actor = { project, thread: yield* peer() }

  const configure = Effect.fnUntraced(function* (enabled: boolean) {
    const { version } = yield* decisions.settings

    return yield* decisions.configure({ version, observer: { ...observer, enabled } })
  })

  yield* configure(true)

  yield* store.appendBatch(origin.thread, [queued, accepted, ended])

  yield* store.appendBatch(actor.thread, [queued, accepted, ended])

  const read = decisions.read(origin)

  const draft = Effect.fnUntraced(function* (scope: DecisionScope, fields: Draft) {
    const { version } = yield* decisions.read(scope)
    const source = { thread: scope.thread, sequence: 2, revision: 0 }

    return {
      project: scope.project,
      version,
      through: 3,
      proposal: { ...fields, source, quote: 'Next' },
    }
  })

  const approve = Effect.fnUntraced(function* (scope: DecisionScope, fields: Draft) {
    const pending = yield* draft(scope, fields)

    return yield* decisions.update(
      {
        ...scope,
        version: pending.version,
        change: { _tag: 'Accept', id: fields.id, text: fields },
      },
      pending,
    )
  })

  const update = Effect.fnUntraced(function* (
    scope: DecisionScope,
    change: DecisionUpdate['change'],
  ) {
    const { version } = yield* decisions.read(scope)

    return yield* decisions.update({ ...scope, version, change })
  })

  yield* approve(origin, { ...text, id: 'initial', operation: 'Add', target: null })

  return {
    actor,
    catalog,
    configure,
    decisions,
    draft,
    filename,
    origin,
    peer,
    approve,
    read,
    store,
    update,
  }
})

const mutations = [
  ['Replace', replace, 2],
  ['Retire', retire, null],
] as const

type NoticeFixture = Effect.Success<typeof noticeFixture>

const expectNoticeOnlyAtOrigin = Effect.fnUntraced(function* (
  { actor, decisions, peer, read }: NoticeFixture,
  replacement: number | null,
) {
  const witness = { project, thread: yield* peer() }

  expect((yield* read).notices).toEqual([{ number: 1, replacement }])
  expect((yield* decisions.read(actor)).notices).toBeUndefined()
  expect((yield* decisions.read(witness)).notices).toBeUndefined()
})

test.each(mutations)(
  'manual %s notifies only the origin without writing history',
  (_, change, next) =>
    run(
      Effect.gen(function* () {
        const scenario = yield* noticeFixture
        const { origin, actor, store, update } = scenario
        const history = Effect.all([store.read(origin.thread), store.read(actor.thread)])
        const before = yield* history

        yield* update(actor, change)

        expect(yield* history).toEqual(before)

        yield* expectNoticeOnlyAtOrigin(scenario, next)
      }),
    ),
)

test.each(mutations)(
  'approved %s notifies only the origin without writing history',
  (operation, _, next) =>
    run(
      Effect.gen(function* () {
        const scenario = yield* noticeFixture
        const { origin, actor, store, approve } = scenario
        const history = Effect.all([store.read(origin.thread), store.read(actor.thread)])
        const before = yield* history

        yield* approve(actor, { ...replacement, id: 'reviewed-change', operation, target: 1 })

        expect(yield* history).toEqual(before)

        yield* expectNoticeOnlyAtOrigin(scenario, next)
      }),
    ),
)

test.each([
  ['Retire', 3, []],
  ['Forget', 2, [{ topic: 'D3', text: second.choice }]],
] as const)(
  'pending notices follow the standing replacement before %s breaks the chain',
  (tag, number, entries) =>
    run(
      Effect.gen(function* () {
        const scenario = yield* noticeFixture
        const { actor, filename, origin, read, update } = scenario

        const memory = Effect.flatMap(SqlClient.SqlClient, (sql) =>
          readThreadMemory(sql, origin.thread),
        ).pipe(Effect.provide(threadDatabaseReader(filename)))

        yield* update(actor, replace)

        yield* update(actor, { _tag: 'Replace', number: 2, text: second })

        const standing = yield* memory

        expect([(yield* read).notices, standing?.notices]).toEqual([
          [{ number: 1, replacement: 3 }],
          [{ number: 1, replacement: 3 }],
        ])

        expect(standing?.entries.map(({ topic, text }) => ({ topic, text }))).toEqual([
          { topic: 'D3', text: second.choice },
        ])

        yield* expectNoticeOnlyAtOrigin(scenario, 3)

        yield* update(actor, { _tag: tag, number })

        const broken = yield* memory

        expect((yield* read).notices).toEqual([{ number: 1, replacement: null }])
        expect(broken?.notices).toEqual([{ number: 1, replacement: null }])
        expect(broken?.entries.map(({ topic, text }) => ({ topic, text }))).toEqual([...entries])
      }),
    ),
)

test('retries do not duplicate notices and only the origin can acknowledge one at a time', () =>
  run(
    Effect.gen(function* () {
      const { origin, actor, approve, decisions, draft, read, store, update } = yield* noticeFixture

      yield* approve(origin, { ...second, id: 'second', operation: 'Add', target: null })

      const { version } = yield* decisions.read(actor)
      const first = decisions.update({ ...actor, version, change: retire })

      yield* first

      expect(yield* Effect.flip(first)).toMatchObject({ reason: 'Busy' })
      expect(yield* Effect.flip(update(actor, retire))).toMatchObject({ reason: 'Busy' })

      yield* update(actor, { _tag: 'Retire', number: 2 })

      const change = { _tag: 'Acknowledge', number: 1 } as const

      expect(yield* Effect.flip(update(actor, change))).toMatchObject({ reason: 'Busy' })

      const pending = yield* draft(origin, {
        ...replacement,
        id: 'still-pending',
        operation: 'Add',
        target: null,
      })

      const before = yield* decisions.read(origin, pending)
      const history = yield* store.read(origin.thread)

      expect(before.notices).toEqual([
        { number: 2, replacement: null },
        { number: 1, replacement: null },
      ])

      expect(before.proposal).toEqual(pending.proposal)

      const acknowledged = yield* decisions.update(
        { ...origin, version: before.version, change },
        pending,
      )

      const after = yield* decisions.read(origin, pending)

      expect(acknowledged).toEqual(after)
      expect(after.notices).toEqual([{ number: 2, replacement: null }])
      expect(after.version).toBe(before.version)
      expect(after.proposal).toEqual(pending.proposal)

      yield* update(origin, { _tag: 'Acknowledge', number: 2 })

      expect((yield* read).notices).toBeUndefined()
      expect(yield* store.read(origin.thread)).toEqual(history)
    }),
  ))

test('collaboration gates delivery and never backfills a change made while disabled', () =>
  run(
    Effect.gen(function* () {
      const { origin, actor, approve, filename, read, update } = yield* noticeFixture

      yield* approve(origin, { ...second, id: 'second', operation: 'Add', target: null })

      yield* update(actor, retire)

      yield* setCollaboration(filename, false)

      yield* update(actor, { _tag: 'Retire', number: 2 })

      expect((yield* read).notices).toBeUndefined()

      yield* setCollaboration(filename, true)

      expect((yield* read).notices).toEqual([{ number: 1, replacement: null }])
    }),
  ))

test('changing a decision in its own origin does not notify the origin', () =>
  run(
    Effect.gen(function* () {
      const { origin, read, update } = yield* noticeFixture

      yield* update(origin, replace)

      const saved = yield* read

      expect(saved.decisions).toMatchObject([
        { number: 2, replaces: 1 },
        { number: 1, retired: true },
      ])

      expect(saved.notices).toBeUndefined()
    }),
  ))

test('a rejected replacement does not notify the origin', () =>
  run(
    Effect.gen(function* () {
      const { actor, read, update } = yield* noticeFixture
      const rejected = update(actor, { ...replace, text })

      expect(yield* Effect.flip(rejected)).toMatchObject({ reason: 'InvalidInput' })

      const saved = yield* read

      expect(saved.decisions).toMatchObject([{ number: 1, retired: false }])
      expect(saved.notices).toBeUndefined()
    }),
  ))

test.each([
  [
    'corrected history',
    "UPDATE thread_events SET payload=json_set(payload,'$.text','Changed') WHERE thread_id=? AND sequence=1",
  ],
  ['missing revision', 'UPDATE project_decisions SET revision=7 WHERE thread_id=?'],
  ['missing evidence', 'UPDATE project_decisions SET sequence=9 WHERE thread_id=?'],
])('retirement does not notify a source with %s', (_, sql) =>
  run(
    Effect.gen(function* () {
      const { actor, filename, origin, read, update } = yield* noticeFixture

      {
        using db = new Database(filename)

        db.run(sql, [origin.thread])
      }

      yield* update(actor, retire)

      const saved = yield* read

      expect(saved.decisions).toMatchObject([{ number: 1, retired: true }])
      expect(saved.notices).toBeUndefined()
    }),
  ),
)

test('a replacement while the origin is archived does not surface on restore', () =>
  run(
    Effect.gen(function* () {
      const { actor, catalog, origin, read, update } = yield* noticeFixture

      yield* catalog.archives.archive(origin.thread, 1)

      yield* update(actor, replace)

      yield* catalog.archives.unarchive(origin.thread)

      const saved = yield* read

      expect(saved.decisions).toMatchObject([
        { number: 2, replaces: 1 },
        { number: 1, retired: true },
      ])

      expect(saved.notices).toBeUndefined()
    }),
  ))

test('after origin deletion, retirement does not leave a notice for that thread ID', () =>
  run(
    Effect.gen(function* () {
      const { actor, catalog, origin, read, update } = yield* noticeFixture
      const snapshot = yield* catalog.deletions.snapshot(origin.thread)

      yield* catalog.deletions.remove(origin.thread, snapshot, null)

      expect(yield* Effect.flip(read)).toMatchObject({ reason: 'NotFound' })

      yield* update(actor, retire)

      yield* catalog.create({ ...settings, cwd: project, project, startId: origin.thread })

      const saved = yield* read

      expect(saved.decisions).toMatchObject([{ number: 1, retired: true, source: null }])
      expect(saved.notices).toBeUndefined()
    }),
  ))

const configureMemory = Effect.fnUntraced(function* ({ catalog }: NoticeFixture, enabled: boolean) {
  const { version } = yield* catalog.memory.read(project)

  return yield* catalog.memory.update({
    project,
    version,
    change: { _tag: 'Configure', policy: { ...privateMemory, enabled } },
  })
})

test.each([
  ['the experiment', (scenario: NoticeFixture, enabled: boolean) => scenario.configure(enabled)],
  ['project memory', configureMemory],
] as const)('disabling %s hides notices and refuses new changes', (_, toggle) =>
  run(
    Effect.gen(function* () {
      const scenario = yield* noticeFixture
      const { actor, origin, approve, read, update } = scenario

      yield* approve(origin, { ...second, id: 'second', operation: 'Add', target: null })

      yield* update(actor, retire)

      expect((yield* read).notices).toEqual([{ number: 1, replacement: null }])

      yield* toggle(scenario, false)

      expect((yield* read).notices).toBeUndefined()

      expect(yield* Effect.flip(update(actor, { _tag: 'Retire', number: 2 }))).toMatchObject({
        reason: 'InvalidInput',
      })

      yield* toggle(scenario, true)

      const saved = yield* read

      expect(saved.decisions).toMatchObject([
        { number: 2, retired: false },
        { number: 1, retired: true },
      ])
    }),
  ),
)

test('workers and coordinators in another project cannot generate origin notices', () =>
  run(
    Effect.gen(function* () {
      const { catalog, decisions, origin, read } = yield* noticeFixture
      const other = '/other'
      const worker = ThreadId.make('worker')

      yield* catalog.addProject(other)

      const foreign = yield* catalog.create({ ...settings, cwd: other, project: other })

      yield* catalog.prepareWorker(worker, origin.thread)

      const { version } = yield* read

      const updateAs = (thread: ThreadId) =>
        decisions.update({ project, thread, version, change: retire })

      expect(yield* Effect.flip(updateAs(foreign))).toMatchObject({ reason: 'NotFound' })
      expect(yield* Effect.flip(updateAs(worker))).toMatchObject({ reason: 'NotFound' })
      expect((yield* decisions.read({ project: other, thread: foreign })).notices).toBeUndefined()

      const saved = yield* read

      expect(saved.decisions).toMatchObject([{ number: 1, retired: false }])
      expect(saved.notices).toBeUndefined()
    }),
  ))

test('a decision does not notify an origin that belongs to another project', () =>
  run(
    Effect.gen(function* () {
      const { actor, catalog, decisions, filename, origin, read, update } = yield* noticeFixture
      const other = '/other'

      yield* catalog.addProject(other)

      using db = new Database(filename)

      db.run('UPDATE threads SET project=? WHERE id=?', [other, origin.thread])

      yield* update(actor, retire)

      const moved = yield* decisions.read({ project: other, thread: origin.thread })

      expect(moved.notices).toBeUndefined()

      db.run('UPDATE threads SET project=? WHERE id=?', [project, origin.thread])

      const saved = yield* read

      expect(saved.decisions).toMatchObject([{ number: 1, retired: true }])
      expect(saved.notices).toBeUndefined()
    }),
  ))
