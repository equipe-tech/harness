import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, modelRouterLayer } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId } from '@harness/contracts/ids'
import { WorkspaceRpc, workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import {
  harnessRuntimeLayer,
  runtimeConfiguration,
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import { Effect, Fiber, FileSystem, Layer, Redacted, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { TestClock } from 'effect/testing'

import { stubLayer } from '../../../packages/provider-claude/src/provider-claude.fixture.ts'
import {
  backendLayer,
  frame,
  message,
} from '../../../packages/provider-codex/src/provider-codex.fixture.ts'
import { localProjectFolders } from './project-folders.ts'
import { serveWorkspace } from './server.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { watchThread } from './thread-watch.ts'
import { noMeterSources } from './workspace-meters.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

test('revisions select the latest saved binding and ignore unrelated unreadable history', async () => {
  const revisions = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const filename = join(cwd, 'threads.sqlite')
    const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(filename)))

    const storage = yield* Layer.build(
      Layer.mergeAll(ThreadStore.sqlite(filename), QuotaLedger.sqlite(filename)),
    )

    const threads = yield* ThreadCatalog.pipe(Effect.provide(catalog))
    const store = yield* ThreadStore.pipe(Effect.provide(storage))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(storage))

    const settings = {
      cwd,
      thinking: 'off',
      systemPrompt,
      speed: 'standard',
    } as const

    const codex = yield* threads.create({ ...settings, model: 'gpt-6-luna' })
    const claude = yield* threads.create({ ...settings, model: 'claude-haiku-5-5' })

    yield* store.append(codex, {
      _tag: 'ProviderAccountBound',
      runId: RunId.make('first'),
      account: 'first',
    })

    yield* store.append(codex, {
      _tag: 'ProviderAccountBound',
      runId: RunId.make('later'),
      account: 'latest',
    })

    using writer = new Database(filename)

    writer.run(
      'INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, 3, ?), (?, 1, ?)',
      [codex, '{', claude, '{'],
    )

    yield* observe({
      provider: 'Codex',
      account: 'first',
      window: 300,
      usedPercent: 85,
      resetsAt: 1000,
      observedAt: 0,
    })

    yield* observe({
      provider: 'Codex',
      account: 'latest',
      window: 300,
      usedPercent: 25,
      resetsAt: 1000,
      observedAt: 0,
    })

    yield* observe({
      provider: 'Claude',
      window: 'five_hour',
      usedPercent: 48,
      resetsAt: 1000,
      observedAt: 0,
    })

    const accounts = Effect.succeed(
      ['first', 'latest'].map((id) => ({ provider: 'Codex' as const, id, label: id })),
    )

    const reader = yield* WorkspaceReader.pipe(
      Effect.provide(localWorkspace(filename, catalog, { ...noMeterSources, accounts })),
    )

    return yield* Effect.all([reader.revision(codex), reader.revision(claude)])
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise)

  expect(revisions).toMatchObject([
    { sequence: 3, quota: { window: 300, usedPercent: 25, resetsAt: 1000, observedAt: 0 } },
    { sequence: 1, quota: { window: 'five_hour', usedPercent: 48, resetsAt: 1000, observedAt: 0 } },
  ])
})

const access = Redacted.make('quota-fixture')

const workspaceClient = (url: URL) => {
  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.mapRequest(
        HttpClientRequest.setHeaders({
          Origin: url.origin,
          Authorization: `Bearer ${Redacted.value(access)}`,
        }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  return RpcClient.make(WorkspaceRpc).pipe(
    Effect.provide(
      RpcClient.layerProtocolHttp({ url: new URL(workspaceRpcPath, url).href }).pipe(
        Layer.provide([http, RpcSerialization.layerJson]),
      ),
    ),
  )
}

const codexHeaders = {
  'X-Codex-Primary-Used-Percent': '29.4',
  'X-Codex-Primary-Window-Minutes': '10080',
  'X-Codex-Primary-Reset-At': '7200',
  'X-Codex-Secondary-Used-Percent': '0',
  'X-Codex-Secondary-Window-Minutes': '0',
  'X-Codex-Secondary-Reset-At': '',
  'X-Codex-Secondary-Reset-After-Seconds': '0',
}

const codexResponse =
  message('Ready.') +
  frame('response.completed', {
    response: { status: 'completed', usage: { input_tokens: 20_000, output_tokens: 9 } },
  })

const systemPrompt = 'Fixture instruction.'

const quotaFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped()
  const database = join(cwd, 'threads.sqlite')
  const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))
  const threads = yield* Effect.provide(ThreadCatalog, catalog)

  const thread = {
    cwd,
    model: 'gpt-6-luna',
    thinking: 'off',
    speed: 'standard',
    systemPrompt,
  } as const

  const id = yield* threads.create(thread)

  return { cwd, database, catalog, thread, id }
})

test('New chat returns all unexpired ledger windows without checking provider usage', async () => {
  const home = await Effect.gen(function* () {
    const { database, catalog } = yield* quotaFixture
    const storage = yield* Layer.build(QuotaLedger.sqlite(database))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(storage))
    const accounts = Effect.succeed([{ provider: 'Claude' as const, id: 'work', label: 'Work' }])

    const shared = {
      provider: 'Claude',
      window: 'seven_day',
      usedPercent: 38,
      resetsAt: 30,
      observedAt: 0,
    }

    yield* Effect.all([
      observe({ ...shared, account: 'work' }),
      observe({ ...shared, account: 'work', window: 'seven_day_opus', usedPercent: 100 }),
      observe({ ...shared, account: 'work', window: 'five_hour', resetsAt: 1 }),
      observe({ ...shared, account: 'removed', usedPercent: 99 }),
    ])

    yield* TestClock.setTime(1)

    const server = yield* serveWorkspace({
      port: 0,
      token: access,
      workspace: localWorkspace(database, catalog, {
        ...noMeterSources,
        accounts,
        usage: () => Effect.die('Unexpected provider check'),
      }),
      folders: localProjectFolders([], () => accounts).pipe(
        Layer.provide([catalog, BunServices.layer]),
      ),
    })

    const client = yield* workspaceClient(server.url)

    return yield* client.GetNewChat()
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise)

  expect(home.accounts).toMatchObject([
    {
      id: 'work',
      windows: [
        { window: 'seven_day', usedPercent: 38 },
        { window: 'seven_day_opus', usedPercent: 100 },
      ],
    },
  ])
})

test('runs and reads threads and New Chat when optional quota storage fails', async () => {
  const { detail, home } = await Effect.gen(function* () {
    const { cwd, database, catalog, thread, id } = yield* quotaFixture

    const providers = modelRouterLayer([
      backendLayer(() => Effect.succeed(new Response(codexResponse))),
    ])

    const { models } = yield* Effect.provide(ModelProvider, providers)

    using writer = new Database(database)

    writer.run('CREATE VIEW provider_quota AS SELECT 1')

    yield* Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(id, 'Continue', 'Interrupt')

      yield* loop.run(id)
    }).pipe(
      Effect.provide(
        harnessRuntimeLayer(database, cwd, runtimeConfiguration(thread)).pipe(
          Layer.provide([providers, workToolServices(database), RunObserver.silent]),
        ),
      ),
    )

    writer.run('DROP VIEW provider_quota')

    writer.run('CREATE TABLE provider_quota (provider TEXT)')

    const tools = yield* runtimeToolDefinitions(database, models)

    const workspace = localWorkspace(database, catalog, {
      models,
      tools,
      accounts: Effect.succeed([{ provider: 'Codex', id: 'acct-fixture', label: 'acct-fixture' }]),
    })

    const server = yield* serveWorkspace({
      port: 0,
      token: access,
      workspace,
      folders: localProjectFolders(models).pipe(Layer.provide([catalog, BunServices.layer])),
    })

    const client = yield* workspaceClient(server.url)

    return yield* Effect.all({ detail: client.GetThread({ id }), home: client.GetNewChat() })
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise)

  expect(detail.status).toBe('Done')
  expect(detail.timeline).toContainEqual(expect.objectContaining({ text: 'Ready.' }))
  expect(detail.meters?.quota).toBeUndefined()
  expect(home.models).toContainEqual(expect.objectContaining({ id: 'gpt-6-luna' }))
  expect(home.quotas).toEqual({})
})

test('clears the last emitted quota at reset without a new thread event', async () => {
  const snapshots = await Effect.gen(function* () {
    const { database, catalog, id } = yield* quotaFixture

    const storage = yield* Layer.build(
      Layer.mergeAll(ThreadStore.sqlite(database), QuotaLedger.sqlite(database)),
    )

    const { observe } = yield* QuotaLedger.pipe(Effect.provide(storage))
    const quota = { window: 300, usedPercent: 25, resetsAt: 250, observedAt: 0 }

    yield* observe({ provider: 'Codex', account: 'acct-fixture', ...quota })

    let reads = 0

    const workspace = localWorkspace(database, catalog, {
      models: [],
      tools: noMeterSources.tools,
      accounts: Effect.sync(() =>
        reads++ === 0 ? [] : [{ provider: 'Codex', id: 'acct-fixture', label: 'acct-fixture' }],
      ),
    })

    const reader = yield* WorkspaceReader.pipe(Effect.provide(workspace))

    const source = { changes: makeThreadChanges(), tail: () => undefined }

    const pull = yield* Stream.toPull(
      watchThread(reader, source, id).pipe(Stream.filter((frame) => frame._tag === 'Detail')),
    )

    const first = yield* pull
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('2 seconds')

    const second = yield* TestClock.withLive(Fiber.join(next).pipe(Effect.timeout('2 seconds')))

    return [...first, ...second].map(({ thread }) => ({
      sequence: thread.sequence,
      usedPercent: thread.meters?.quota?.usedPercent,
    }))
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise)

  expect(snapshots).toEqual([
    { sequence: 0, usedPercent: 25 },
    { sequence: 0, usedPercent: undefined },
  ])
})

const quotaScenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped()
  const database = join(cwd, 'threads.sqlite')
  const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))
  const threads = yield* Effect.provide(ThreadCatalog, catalog)

  const claude = stubLayer({
    cwd,
    accountsDirectory: join(cwd, 'claude-accounts'),
    env: { STUB_QUOTA: '1', STUB_DEFAULT_EMAIL: 'claude@example.com' },
  })

  let requests = 0

  const codex = backendLayer(() =>
    Effect.sync(
      () =>
        new Response(codexResponse, {
          headers: { 'Content-Type': 'text/event-stream', ...(requests++ === 0 && codexHeaders) },
        }),
    ),
  )

  const providers = modelRouterLayer([codex, claude])
  const provider = yield* Effect.provide(ModelProvider, providers)
  const { models } = provider
  const tools = yield* runtimeToolDefinitions(database, models)
  let codexAccounts = ['acct-fixture']

  const accounts = Effect.map(provider.accounts?.() ?? Effect.succeed([]), (listed) => [
    ...listed.filter((account) => account.provider === 'Claude'),
    ...codexAccounts.map((id) => ({ provider: 'Codex' as const, id, label: id })),
  ]).pipe(Effect.orElseSucceed(() => []))

  const server = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database, catalog, { models, tools, accounts }),
    folders: localProjectFolders(models, () => accounts).pipe(
      Layer.provide([catalog, BunServices.layer]),
    ),
  })

  const client = yield* workspaceClient(server.url)
  const empty = yield* client.GetNewChat()

  const run = (model: string, thinking: 'off' | 'low') =>
    Effect.gen(function* () {
      const thread = { model, thinking, systemPrompt, speed: 'standard' as const, cwd }
      const id = yield* threads.create(thread)
      const before = yield* client.GetThread({ id })

      const runtime = harnessRuntimeLayer(database, cwd, runtimeConfiguration(thread)).pipe(
        Layer.provide([providers, workToolServices(database), RunObserver.silent]),
      )

      return yield* Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.submit(id, 'follow-up', 'Interrupt')

        yield* loop.run(id)

        const first = yield* client.GetThread({ id })

        yield* loop.submit(id, 'follow-up', 'Interrupt')

        yield* loop.run(id)

        const later = yield* client.GetThread({ id })

        return { before, first, later }
      }).pipe(Effect.provide(runtime))
    })

  const codexRun = yield* run('gpt-6-luna', 'off')
  const claudeRun = yield* run('claude-haiku-5-5', 'low')

  yield* TestClock.setTime(900_001)

  const home = yield* client.GetNewChat()

  const draftId = yield* threads.create({
    cwd,
    model: 'gpt-6-luna',
    thinking: 'off',
    speed: 'standard',
    systemPrompt,
  })

  const draft = yield* client.GetThread({ id: draftId })

  using writer = new Database(database)

  writer.run("UPDATE threads SET model = 'gpt-6-luna' WHERE id = ?", [claudeRun.later.id])

  const movedToCodex = yield* client.GetThread({ id: claudeRun.later.id })

  codexAccounts = ['acct-other', 'acct-fixture']

  const switched = yield* client.GetNewChat()
  const switchedDraft = yield* client.GetThread({ id: draftId })
  const switchedBound = yield* client.GetThread({ id: codexRun.later.id })

  return {
    empty,
    runs: [codexRun, claudeRun],
    home,
    switched,
    draft,
    movedToCodex,
    switchedDraft,
    switchedBound,
  }
})

test('keeps the latest observed quotas across responses without quota data', async () => {
  const observed = await quotaScenario.pipe(
    Effect.scoped,
    Effect.provide([BunServices.layer, TestClock.layer()]),
    Effect.runPromise,
  )

  const { empty, runs, home, switched, draft, movedToCodex, switchedDraft, switchedBound } =
    observed

  const expected = {
    Codex: { usedPercent: 29, window: 10_080, resetsAt: 7_200_000, observedAt: 0 },
    Claude: { usedPercent: 31, window: 'seven_day', resetsAt: 7_200_000, observedAt: 0 },
  }

  expect(empty.quotas).toEqual({})
  expect(home.quotas).toEqual(expected)
  expect(switched.quotas).toEqual({ Claude: expected.Claude })
  expect(draft.meters).toEqual({ quota: expected.Codex })
  expect(movedToCodex.meters?.quota).toEqual(expected.Codex)
  expect(switchedDraft.meters).toBeUndefined()
  expect(switchedBound.meters?.quota).toEqual(expected.Codex)
  expect(runs.map(({ first }) => first.provider)).toEqual(['Codex', 'Claude'])

  expect(runs.map(({ later }) => later.runUsage)).toEqual([
    { inputTokens: 20_000, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { inputTokens: 10_008, outputTokens: 9, cacheReadTokens: 5, cacheWriteTokens: 3 },
  ])

  for (const { before, first } of runs) {
    expect(before.meters).toBeUndefined()
    expect(first.meters?.quota).toEqual(expected[first.provider])
  }
})
