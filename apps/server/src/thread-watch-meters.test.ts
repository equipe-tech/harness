import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { threadDatabaseReader, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { makeThreadWatchReads } from './thread-watch.ts'
import { makeQuotaReader, noMeterSources } from './workspace-meters.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const first = ThreadId.make('first')
const second = ThreadId.make('second')

const quotaFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
  const ledger = Context.get(yield* Layer.build(QuotaLedger.sqlite(filename)), QuotaLedger)
  const sql = Context.get(yield* Layer.build(threadDatabaseReader(filename)), SqlClient.SqlClient)

  const batch = (...names: ReadonlyArray<string>) =>
    makeQuotaReader(
      sql,
      {
        ...noMeterSources,
        accounts: Effect.succeed(
          names.map((id) => ({ provider: 'Codex' as const, id, label: id })),
        ),
      },
      [first, second],
    )

  return { batch, store, observe: ledger.observe }
})

test('a binding committed after the first meter read appears only in the next batch', () =>
  Effect.gen(function* () {
    const { batch, store, observe } = yield* quotaFixture
    const window = { provider: 'Codex', window: 300, observedAt: 0, resetsAt: 1000 } as const

    const bind = (account: string) =>
      store.append(second, {
        _tag: 'ProviderAccountBound',
        runId: RunId.make(account),
        account,
      })

    yield* observe({ ...window, account: 'work', usedPercent: 70 })

    yield* observe({ ...window, account: 'personal', usedPercent: 25 })

    yield* bind('personal')

    const current = yield* batch('work', 'personal')

    expect((yield* current('Codex', first)).quota?.usedPercent).toBe(70)

    yield* bind('work')

    expect((yield* current('Codex', second)).quota?.usedPercent).toBe(25)

    const next = yield* batch('work', 'personal')

    expect((yield* next('Codex', second)).quota?.usedPercent).toBe(70)
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise))

test('exhausted accounts and the implicit Claude account stay in one quota batch', () =>
  Effect.gen(function* () {
    const { batch, observe } = yield* quotaFixture
    const accounts = ['work', 'personal', 'backup']
    const window = { provider: 'Codex', window: 300, observedAt: 0, resetsAt: 1000 } as const

    const claude = {
      provider: 'Claude',
      window: 'five_hour',
      observedAt: 0,
      resetsAt: 100,
    } as const

    for (const account of accounts) {
      yield* observe({ ...window, account, usedPercent: 100 })
    }

    yield* observe({ ...claude, usedPercent: 64 })

    const current = yield* batch(...accounts)

    expect((yield* current('Claude')).quota?.usedPercent).toBe(64)
    expect((yield* current('Codex', first)).quota?.usedPercent).toBe(100)

    yield* observe({ ...window, account: 'personal', observedAt: 1, usedPercent: 12 })

    yield* observe({ ...claude, observedAt: 1, usedPercent: 75 })

    expect((yield* current('Codex', second)).quota?.usedPercent).toBe(100)
    expect((yield* current('Claude')).quota?.usedPercent).toBe(64)

    const next = yield* batch(...accounts)

    expect((yield* next('Codex', second)).quota?.usedPercent).toBe(12)
    expect((yield* next('Claude')).quota?.usedPercent).toBe(75)

    yield* TestClock.setTime(100)

    expect((yield* current('Claude')).quota).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise))

test('a batch with only the implicit Claude account shares its window across threads', () =>
  Effect.gen(function* () {
    const { batch, observe } = yield* quotaFixture
    const window = { provider: 'Claude', window: 'five_hour', resetsAt: 100 } as const

    yield* observe({ ...window, observedAt: 0, usedPercent: 20 })

    const current = yield* batch()

    expect((yield* current('Claude', first)).quota?.usedPercent).toBe(20)

    yield* observe({ ...window, observedAt: 1, usedPercent: 50 })

    expect((yield* current('Claude', second)).quota?.usedPercent).toBe(20)
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise))

test('watchers share account discovery and keep bindings, branches and quota windows distinct', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const filename = join(directory, 'threads.sqlite')
    const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(filename)))
    const threads = yield* ThreadCatalog.pipe(Effect.provide(catalog))
    const project = (name: string) => join(directory, name)

    const branch = (cwd: string, name: string) =>
      fs.writeFileString(join(cwd, '.git', 'HEAD'), `ref: refs/heads/${name}\n`)

    for (const name of ['main', 'review']) {
      yield* fs.makeDirectory(join(project(name), '.git'), { recursive: true })

      yield* branch(project(name), name)
    }

    const create = (model: string, cwd = project('main')) =>
      threads.create({
        model,
        cwd,
        account: 'work',
        thinking: 'low',
        systemPrompt: 'Fixture',
        speed: 'standard',
      })

    const bound = yield* create('gpt-6-luna')
    const preferred = yield* create('gpt-6-luna', project('review'))
    const sonnet = yield* create('claude-sonnet-4')
    const opus = yield* create('claude-opus-4')
    const ids = [bound, preferred, sonnet, opus]

    let personal = true
    let listings = 0

    const accounts = Effect.sync(() => {
      listings++

      return (personal ? ['work', 'personal'] : ['work']).map((id) => ({
        id,
        label: id,
        provider: 'Codex' as const,
      }))
    })

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const reader = yield* makeThreadWatchReads(yield* WorkspaceReader)
      const revisions = Effect.forEach(ids, reader.revision, { concurrency: 'unbounded' })

      expect((yield* revisions).map((row) => row.quota)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ])

      expect(listings).toBe(0)

      yield* store.append(bound, {
        _tag: 'ProviderAccountBound',
        runId: RunId.make('bound'),
        account: 'personal',
      })

      const { observe } = yield* QuotaLedger.pipe(Effect.provide(QuotaLedger.sqlite(filename)))
      const times = { resetsAt: 1000, observedAt: 0 }

      yield* observe({ ...times, provider: 'Codex', account: 'work', window: 300, usedPercent: 70 })

      yield* observe({
        ...times,
        provider: 'Codex',
        account: 'personal',
        window: 300,
        usedPercent: 25,
        resetsAt: 100,
      })

      yield* observe({ ...times, provider: 'Claude', window: 'seven_day_sonnet', usedPercent: 94 })

      yield* observe({ ...times, provider: 'Claude', window: 'five_hour', usedPercent: 62 })

      const show = Effect.map(revisions, (rows) =>
        rows.map(({ branch, quota }) => [branch, quota?.usedPercent]),
      )

      expect(yield* show).toEqual([
        ['main', 25],
        ['review', 70],
        ['main', 94],
        ['main', 62],
      ])

      expect(listings).toBe(1)

      yield* TestClock.adjust('100 millis')

      yield* branch(project('main'), 'topic')

      expect(yield* show).toEqual([
        ['topic', undefined],
        ['review', 70],
        ['topic', 94],
        ['topic', 62],
      ])

      personal = false

      const details = yield* Effect.forEach(ids, reader.readThread, { concurrency: 'unbounded' })

      expect(details.map(({ detail }) => detail.meters?.quota?.usedPercent)).toEqual([
        70, 70, 94, 62,
      ])

      expect(listings).toBe(3)
    }).pipe(
      Effect.scoped,
      Effect.provide(localWorkspace(filename, catalog, { ...noMeterSources, accounts })),
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise))
