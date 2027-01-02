import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { StandingOrders } from '@harness/agent-loop/standing-orders'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Option } from 'effect'
import { Statement } from 'effect/sql'

import { threadStandingOrders } from './captain-orders.ts'
import { makeCoordination } from './coordination.ts'
import {
  readStoredThread,
  runtimeConfiguration,
  ThreadCatalog,
  threadCatalogLayer,
} from './thread-runtime.ts'
import { runScenario, startProject } from './thread-starts.fixture.ts'

const settings = { model: 'fixture', thinking: 'low', speed: 'standard', account: null }

const fixture = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject

  const first = {
    _tag: 'InputQueued',
    inputId: InputId.make('plan'),
    text: 'Plan',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  } as const

  const captain = yield* catalog.captain.appoint({
    ...settings,
    cwd: thread.cwd,
    systemPrompt: '',
    replaces: undefined,
    first,
  })

  return { catalog, filename, captain, first, cwd: thread.cwd, thread }
})

test('migrates a pre-captain database and preserves old inserts and appointment on reopen', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, thread } = yield* startProject
      const old = yield* catalog.create(thread)

      using db = new Database(filename)

      db.exec(`
      DROP TRIGGER end_captain_appointment;
      DROP TRIGGER forget_run_orders;
      DROP INDEX appointed_captain;
      DROP TABLE standing_orders;
      DROP TABLE run_orders;
      ALTER TABLE threads DROP COLUMN captain;
      ALTER TABLE threads DROP COLUMN from_captain;
    `)

      expect(Option.getOrThrow(yield* readStoredThread(filename, old)).captain).toBeNull()

      const open = ThreadCatalog.pipe(Effect.provide(threadCatalogLayer(filename)))
      const migrated = yield* open

      expect(Option.getOrThrow(yield* migrated.find(old)).captain).toBeNull()

      const first = {
        _tag: 'InputQueued',
        inputId: InputId.make('plan'),
        text: 'Plan',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      } as const

      const id = yield* migrated.captain.appoint({
        ...settings,
        cwd: thread.cwd,
        systemPrompt: '',
        first,
        replaces: undefined,
      })

      db.run(`INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed)
      VALUES ('old-writer', '/project', '', 'fixture', 'low', 'standard')`)

      const reopened = yield* open

      expect(Option.getOrThrow(yield* reopened.find(id)).captain).toBe('Appointed')

      expect(
        Option.getOrThrow(yield* reopened.find(ThreadId.make('old-writer'))).captain,
      ).toBeNull()

      expect(() =>
        db.run("UPDATE threads SET captain = 'Appointed' WHERE id = 'old-writer'"),
      ).toThrow()
    }),
  ))

test('pins even empty standing orders across restart and shares the parent pin with a side chat', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, captain, cwd, first, thread } = yield* fixture
      const open = StandingOrders.pipe(Effect.provide(threadStandingOrders(filename)))
      const initial = yield* open
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
      const run = RunId.make('initial-run')
      const nextRun = RunId.make('next-run')
      const side = ThreadId.make('side')
      const ordinary = yield* catalog.create(thread)

      expect(yield* catalog.standingOrders.get(cwd)).toEqual({ text: '', revision: 0 })

      const [accepted] = yield* store.appendBatch(captain, [
        { _tag: 'InputAccepted', inputId: first.inputId, runId: run },
      ])

      expect(yield* initial.forRun(captain, run)).toBe('')

      const through = accepted?.sequence ?? 0

      expect(
        yield* catalog.standingOrders.save(cwd, { text: 'Review twice.', revision: 0 }),
      ).toEqual({ text: 'Review twice.', revision: 1 })

      expect(
        yield* catalog.standingOrders.save(cwd, { text: 'Other.', revision: 0 }).pipe(Effect.flip),
      ).toMatchObject({ reason: 'StandingOrdersChanged' })

      const reopened = yield* open

      expect(yield* reopened.forRun(captain, run)).toBe('')

      expect(yield* reopened.forRun(ordinary, nextRun)).toBeUndefined()

      const editChat = {
        id: side,
        parent: captain,
        through,
        access: 'Edits',
        settings,
        account: null,
      } as const

      expect(yield* catalog.sideChats.create(editChat).pipe(Effect.flip)).toMatchObject({
        reason: 'CaptainReadOnly',
      })

      yield* catalog.sideChats.create({
        id: side,
        parent: captain,
        through,
        access: 'ReadOnly',
        settings,
        account: null,
      })

      expect(yield* catalog.sideChats.setAccess(side, 'Edits')).toBe(false)
      expect(yield* reopened.forRun(side, run)).toBe('')

      const [, nextAccepted] = yield* store.appendBatch(captain, [
        { _tag: 'RunEnded', runId: run },
        { _tag: 'InputAccepted', inputId: InputId.make('next'), runId: nextRun },
      ])

      expect(yield* reopened.forRun(captain, nextRun)).toBe('Review twice.')
      expect(yield* reopened.forRun(side, run)).toBe('')
      expect(yield* reopened.forRun(side, nextRun)).toBe('')

      const late = ThreadId.make('late-side')

      yield* catalog.sideChats.create({ ...editChat, id: late, access: 'ReadOnly' })

      expect(yield* reopened.forRun(late, nextRun)).toBe('')

      const recent = ThreadId.make('recent-side')

      yield* catalog.sideChats.create({
        ...editChat,
        id: recent,
        through: nextAccepted?.sequence ?? 0,
        access: 'ReadOnly',
      })

      expect(yield* catalog.standingOrders.save(cwd, { text: '', revision: 1 })).toEqual({
        text: '',
        revision: 2,
      })

      expect(yield* reopened.forRun(captain, nextRun)).toBe('Review twice.')

      const finalRun = RunId.make('final-run')

      yield* store.appendBatch(captain, [
        { _tag: 'RunEnded', runId: nextRun },
        { _tag: 'InputAccepted', inputId: InputId.make('last'), runId: finalRun },
        { _tag: 'RunEnded', runId: finalRun },
      ])

      expect(yield* reopened.forRun(captain, finalRun)).toBe('')
      expect(yield* reopened.forRun(recent, finalRun)).toBe('Review twice.')

      yield* catalog.deletions.remove(captain, yield* catalog.deletions.snapshot(captain), null)

      using db = new Database(filename)

      expect(db.query('SELECT count(*) AS total FROM run_orders').get()).toEqual({ total: 0 })
    }),
  ))

test('a side chat inherits no orders from an ordinary thread or an unpinned fork', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, captain, cwd, first, thread } = yield* fixture
      const orders = yield* StandingOrders.pipe(Effect.provide(threadStandingOrders(filename)))
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
      const ordinary = yield* catalog.create(thread)

      const fork = Effect.fnUntraced(function* (id: string, parent: ThreadId, through: number) {
        const chat = ThreadId.make(id)

        yield* catalog.sideChats.create({
          id: chat,
          parent,
          through,
          access: 'ReadOnly',
          settings,
          account: null,
        })

        return chat
      })

      yield* catalog.standingOrders.save(cwd, { text: 'Review twice.', revision: 0 })

      const neverRan = yield* fork('never-ran', captain, 2)
      const ordinaryChat = yield* fork('ordinary-chat', ordinary, 0)
      const oldRun = RunId.make('before-orders')

      const [accepted] = yield* store.appendBatch(captain, [
        { _tag: 'InputAccepted', inputId: first.inputId, runId: oldRun },
        { _tag: 'RunEnded', runId: oldRun },
      ])

      const oldChat = yield* fork('old-chat', captain, accepted?.sequence ?? 0)

      yield* orders.forRun(captain, RunId.make('later'))

      const sideRun = RunId.make('side-run')

      expect(yield* orders.forRun(neverRan, sideRun)).toBe('')
      expect(yield* orders.forRun(oldChat, sideRun)).toBe('')
      expect(yield* orders.forRun(ordinaryChat, sideRun)).toBeUndefined()
    }),
  ))

test('removal hides the appointment and orders; re-adding the folder restores them', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, captain, first, cwd } = yield* fixture

      yield* catalog.standingOrders.save(cwd, { text: 'Use the project checklist.', revision: 0 })

      const orders = yield* StandingOrders.pipe(Effect.provide(threadStandingOrders(filename)))

      yield* catalog.removeProject(cwd, 100)

      expect(yield* orders.forRun(captain, RunId.make('removed'))).toBe('')

      expect(yield* catalog.captain.origin(cwd, first.inputId).pipe(Effect.flip)).toMatchObject({
        reason: 'NotFound',
      })

      expect(yield* catalog.standingOrders.get(cwd).pipe(Effect.flip)).toMatchObject({
        reason: 'NotFound',
      })

      expect(
        yield* catalog.standingOrders.save(cwd, { text: '', revision: 1 }).pipe(Effect.flip),
      ).toMatchObject({ reason: 'NotFound' })

      expect(yield* makeCoordination(filename).access(captain).pipe(Effect.flip)).toMatchObject({
        reason: 'Unauthorized',
      })

      yield* catalog.addProject(cwd)

      expect(yield* catalog.captain.origin(cwd, first.inputId)).toBe(captain)

      expect(yield* catalog.standingOrders.get(cwd)).toEqual({
        text: 'Use the project checklist.',
        revision: 1,
      })
    }),
  ))

test('captain starts do not create an implicit group and orders never spill to the ordinary sender', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, captain, cwd } = yield* fixture

      const peer = () =>
        catalog.create({
          cwd,
          systemPrompt: '',
          model: 'fixture',
          thinking: 'low',
          speed: 'standard',
        })

      const child = yield* peer()
      const sender = yield* peer()
      const sibling = yield* peer()
      const policy = makeCoordination(filename)

      yield* policy.started(captain, child)

      yield* policy.started(sender, sibling)

      expect((yield* policy.get(cwd)).groups).toMatchObject([{ threads: [sender, sibling].sort() }])

      yield* catalog.standingOrders.save(cwd, { text: 'Pair on API changes.', revision: 0 })

      const orders = yield* StandingOrders.pipe(Effect.provide(threadStandingOrders(filename)))
      const run = RunId.make('run')

      expect(yield* orders.forRun(child, run)).toBe('Pair on API changes.')

      expect(yield* orders.forRun(sibling, run)).toBeUndefined()
      expect(yield* orders.forRun(sender, run)).toBeUndefined()

      expect(
        runtimeConfiguration({
          ...Option.getOrThrow(yield* catalog.find(captain)),
          thinking: 'low',
          speed: 'standard',
        }).captain,
      ).toBe('Appointed')
    }),
  ))

test('the captain cannot reconnect to another project folder without standing orders', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, captain, cwd } = yield* fixture

      expect(
        yield* catalog.storage
          .reconnect({
            id: captain,
            path: cwd,
            project: null,
            nextPath: '/new-project',
            nextProject: null,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ operation: 'update' })

      expect(yield* catalog.find(captain)).toMatchObject({ value: { cwd, captain: 'Appointed' } })
    }),
  ))

test('an ordinary thread reconnects even when its old project has standing orders', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, thread } = yield* startProject
      const id = yield* catalog.create({ ...thread, project: undefined })

      yield* catalog.standingOrders.save('/project', { text: 'Old instructions.', revision: 0 })

      yield* catalog.storage.reconnect({
        id,
        path: '/project',
        project: null,
        nextPath: '/new-project',
        nextProject: null,
      })

      expect(yield* catalog.find(id)).toMatchObject({ value: { cwd: '/new-project' } })
    }),
  ))

test('a thread started by the captain uses the orders of its repaired project', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, captain, thread, filename } = yield* fixture
      const id = yield* catalog.create({ ...thread, cwd: '/worktree', origin: undefined })

      yield* makeCoordination(filename).started(captain, id)

      yield* catalog.addProject('/new-project')

      yield* catalog.standingOrders.save('/project', { text: 'Old instructions.', revision: 0 })

      yield* catalog.standingOrders.save('/new-project', { text: 'New instructions.', revision: 0 })

      yield* catalog.storage.reconnect({
        id,
        path: '/worktree',
        project: '/project',
        nextPath: '/worktree',
        nextProject: '/new-project',
      })

      const orders = yield* StandingOrders.pipe(Effect.provide(threadStandingOrders(filename)))

      expect(yield* orders.forRun(id, RunId.make('after-repair'))).toBe('New instructions.')
    }),
  ))

test('a former captain cannot record a start or append a request', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, captain, thread, filename, first } = yield* fixture
      const target = yield* catalog.create(thread)
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)

      yield* store.append(captain, { _tag: 'InputWithdrawn', inputId: first.inputId })

      yield* catalog.archives.archive(captain, 100)

      yield* catalog.archives.unarchive(captain)

      expect(
        yield* makeCoordination(filename).started(captain, target).pipe(Effect.flip),
      ).toMatchObject({ reason: 'Unauthorized' })

      const request = {
        _tag: 'ThreadRequested',
        runId: RunId.make('former-run'),
        toolCallId: ToolCallId.make('dispatch'),
        request: InputId.make('former-request'),
        target,
        text: 'Review this.',
        notify: true,
      } as const

      expect(
        yield* store.appendBatch(captain, [request], undefined, {
          coordination: { source: captain, target, request: true },
        }),
      ).toEqual([])
    }),
  ))

test('the append transaction refuses an outcome after its wait was discarded', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, captain, thread, filename, first } = yield* fixture
      const target = yield* catalog.create(thread)
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
      const request = InputId.make('missing-wait')

      yield* store.appendBatch(captain, [
        {
          _tag: 'ThreadRequested',
          runId: RunId.make('sending'),
          toolCallId: ToolCallId.make('dispatch'),
          request,
          target,
          text: 'Review this.',
          notify: true,
        },
        { _tag: 'ThreadNotificationSkipped', request, captainDiscarded: true },
      ])

      expect(
        yield* store.appendBatch(
          captain,
          [{ ...first, inputId: InputId.make('outcome:missing-wait') }],
          undefined,
          { coordination: { source: captain, outcomes: [request] } },
        ),
      ).toEqual([])
    }),
  ))

test('captain work stays readable while another connection owns the write lock', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, cwd } = yield* fixture

      yield* Effect.gen(function* () {
        const catalog = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
        const captain = yield* catalog.captain.origin(cwd, InputId.make('plan'))

        if (captain === undefined) {
          return yield* Effect.die('Missing captain')
        }

        using db = new Database(filename)

        db.exec('BEGIN IMMEDIATE')

        expect(yield* catalog.captainWork.get(captain)).toEqual([
          { _tag: 'Input', inputId: InputId.make('plan'), text: 'Plan' },
        ])
      }).pipe(Effect.provide(threadDatabaseWorkers(filename)))
    }),
  ))

test('captain polls do not reread settled history and the idle guard does not resolve request titles', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, captain, first, thread } = yield* fixture
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
      const target = yield* catalog.create(thread)
      const runId = RunId.make('run')
      const request = InputId.make('review')

      yield* store.appendBatch(captain, [
        { _tag: 'InputAccepted', inputId: first.inputId, runId },
        { _tag: 'RunEnded', runId },
      ])

      expect(yield* catalog.captainWork.get(captain)).toEqual([])

      const reads: Array<ReadonlyArray<unknown>> = []
      const titles: Array<string> = []

      const trace = Statement.CurrentTransformer.of((statement) =>
        Effect.sync(() => {
          const [query, parameters] = statement.compile()

          if (query.includes('payload AS data')) {
            reads.push(parameters.filter((value) => typeof value === 'number'))
          }

          if (query.includes('SELECT COALESCE(title,')) {
            titles.push(query)
          }

          return statement
        }),
      )

      expect(
        yield* catalog.captainWork
          .get(captain)
          .pipe(Effect.provideService(Statement.CurrentTransformer, trace)),
      ).toEqual([])

      expect(reads).toEqual([])

      yield* store.append(captain, {
        _tag: 'ThreadRequested',
        request,
        runId,
        toolCallId: ToolCallId.make('call'),
        target,
        text: 'Review this.',
        title: 'Reviewer',
        notify: false,
      })

      expect(
        yield* catalog.captainWork
          .ensureIdle(captain)
          .pipe(Effect.provideService(Statement.CurrentTransformer, trace), Effect.flip),
      ).toMatchObject({ reason: 'CaptainHasWork' })

      expect(titles).toEqual([])
      expect(reads).toEqual([[4, 4, 4, 4]])

      expect(yield* catalog.captainWork.get(captain)).toEqual([
        { _tag: 'Request', request, target, title: 'Reviewer', state: 'Open' },
      ])

      using db = new Database(filename)

      db.run(
        "UPDATE thread_events SET payload = json_set(payload, '$.text', 1) WHERE thread_id = ? AND sequence = 2",
        [captain],
      )

      expect(yield* catalog.captainWork.get(captain).pipe(Effect.flip)).toMatchObject({
        operation: 'find',
      })
    }),
  ))
