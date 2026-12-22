import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { patchTimeline } from '@harness/contracts/timeline-patch'
import {
  threadMetadataHeader,
  threadPatchHeader,
  WorkspaceRpc,
  workspaceRpcPath,
} from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadFrame } from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Result,
  Scope,
  Stream,
} from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import {
  assistantText,
  hold,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { previewProjectFolders } from './preview-workspace.ts'
import { failure } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const scope = Scope.makeUnsafe()
const access = Redacted.make('thread-execution-fixture')
const authorization = `Bearer ${Redacted.value(access)}`
const finalText = 'Saved the requested answer.'
const recoveredText = 'Recovered after the failure.'
const originalInput = InputId.make('browser-attempt')

const httpClient = (url: URL) => {
  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.mapRequest(
        HttpClientRequest.setHeaders({ Origin: url.origin, Authorization: authorization }),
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

const noTimeline = (): Pick<ThreadDetail, 'timeline'> & Partial<Pick<ThreadDetail, 'status'>> => ({
  timeline: [],
})

const watch = (url: URL, id: ThreadId, credential: string) =>
  workspaceStream(url, (client) =>
    client.WatchThread({ id }, { headers: { authorization: credential } }),
  ).pipe(
    Stream.filter((frame) => frame._tag === 'Detail'),
    Stream.map(({ thread }) => thread),
  )

const history = (request: ModelRequest) => JSON.stringify(request.messages)

const sessionFrom = (request: ModelRequest) =>
  Number(/session ID (\d+)/.exec(history(request))?.[1])

const commandProvider = (polled: Deferred.Deferred<string>) => {
  let session = Number.NaN

  return scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'start-command', {
          code: [
            'const started = await tools.exec_command({',
            '  shell: "/bin/sh",',
            '  login: false,',
            '  stream_stdin: true, cmd: \'read text; printf "collected:%s" "$text"\',',
            '  yield_time_ms: 250',
            '});',
            'text(`session ID ${started.session_id}`);',
          ].join('\n'),
        }),
        responseEnded('ToolUse'),
      ),
    (request) => {
      session = sessionFrom(request)

      return Stream.make(assistantText('Started the command.'), responseEnded())
    },
    () =>
      Stream.make(
        toolCall('exec', 'poll-command', {
          code: [
            'const polled = await tools.write_stdin({',
            `  session_id: ${session},`,
            String.raw`  chars: "payload\n",`,
            '  yield_time_ms: 5000',
            '});',
            'text(polled.output);',
          ].join('\n'),
        }),
        responseEnded('ToolUse'),
      ),
    (request) =>
      Stream.fromEffect(Deferred.succeed(polled, history(request))).pipe(
        Stream.drain,
        Stream.concat(Stream.make(assistantText('Collected the output.'), responseEnded())),
      ),
  ])
}

const start = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-execution-' })
  const database = join(directory, 'threads.sqlite')
  const release = yield* Deferred.make<void>()
  const atAnswer = yield* Deferred.make<void>()
  const failLater = yield* Deferred.make<void>()
  const atLater = yield* Deferred.make<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'fixture-call', { code: 'text(await tools.read({ path: "note.txt" }))' }),
        responseEnded('ToolUse'),
      ),
    () =>
      Stream.fromEffect(
        Deferred.succeed(atAnswer, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Stream.drain, Stream.concat(Stream.make(assistantText(finalText), responseEnded()))),
    () =>
      Stream.fromEffect(
        Deferred.succeed(atLater, undefined).pipe(Effect.andThen(Deferred.await(failLater))),
      ).pipe(
        Stream.drain,
        Stream.concat(
          Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
        ),
      ),
    () => Stream.make(assistantText(recoveredText), responseEnded()),
  ])

  const polled = yield* Deferred.make<string>()
  const commands = commandProvider(polled)
  const commandDirectory = join(directory, 'commands')

  yield* fs.writeFileString(join(directory, 'note.txt'), 'Fixture file contents.')

  yield* fs.makeDirectory(commandDirectory)

  const create = (cwd: string) =>
    Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.create({
        cwd,
        systemPrompt: 'Fixture system prompt.',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      }),
    ).pipe(Effect.provide(threadCatalogLayer(database)))

  const id = yield* create(directory)
  const commandThread = yield* create(commandDirectory)

  yield* ThreadStore.pipe(Effect.provide(ThreadStore.sqlite(database)))

  const { url } = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database),
    folders: previewProjectFolders,
    execution: threadExecutionLayer(database, (cwd) =>
      cwd === commandDirectory ? commands.layer : provider.layer,
    ).pipe(Layer.provide(BunServices.layer)),
  })

  return {
    url,
    directory,
    database,
    id,
    atAnswer,
    release,
    atLater,
    failLater,
    commandThread,
    polled,
    provider,
  }
})

const settings = { model: 'stub', thinking: 'low', speed: 'standard' } as const
const fastSettings = { ...settings, speed: 'fast' } as const

const scenario = (fixture: Effect.Success<typeof start>) =>
  Effect.gen(function* () {
    const { url, directory, database, id, release, atAnswer, atLater, failLater } = fixture
    const { commandThread, polled, provider } = fixture
    const fs = yield* FileSystem.FileSystem
    const rpc = yield* httpClient(url)
    const request = { id, inputId: originalInput, text: 'Read the saved note.' }
    const stream = watch(url, id, authorization)
    const initial = yield* stream.pipe(Stream.runHead, Effect.map(Option.getOrThrow))

    const blocked = yield* withThreadLock(
      database,
      id,
      rpc.SubmitThreadInput(request).pipe(Effect.result),
    )

    const aliasDirectory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-alias-' })
    const alias = join(aliasDirectory, 'threads.sqlite')

    yield* fs.symlink(join(directory, 'threads.sqlite'), alias)

    const blockedThroughAlias = yield* withThreadLock(
      alias,
      id,
      Effect.all({
        submit: rpc.SubmitThreadInput(request).pipe(Effect.result),
        settings: rpc.UpdateThreadSettings({ id, ...fastSettings }).pipe(Effect.result),
      }),
    )

    const subscribed = yield* Deferred.make<void>()

    const settingsObserver = yield* stream.pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild,
    )

    yield* Deferred.await(subscribed)

    yield* rpc.UpdateThreadSettings({ id, ...fastSettings })

    const refreshed = Array.from(yield* Fiber.join(settingsObserver), ({ speed }) => speed)

    const observer = yield* stream.pipe(
      Stream.filter((snapshot) =>
        snapshot.timeline.some(
          (entry) =>
            entry._tag === 'Work' &&
            entry.steps.some((step) => step._tag === 'Tool' && step.status === 'Completed'),
        ),
      ),
      Stream.runHead,
      Effect.forkChild,
    )

    const accepted = yield* rpc.SubmitThreadInput(request)

    yield* Deferred.await(atAnswer)

    const active = Option.getOrThrow(yield* Fiber.join(observer))

    const activeUpdate = yield* rpc.UpdateThreadSettings({ id, ...settings }).pipe(Effect.result)

    const activeSettings = yield* rpc.GetThread({ id })

    const busy = yield* rpc
      .SubmitThreadInput({ ...request, inputId: InputId.make('different-input') })
      .pipe(Effect.result)

    const repeated = yield* rpc.SubmitThreadInput(request)

    const unauthorized = yield* watch(url, id, 'Bearer incorrect').pipe(
      Stream.runHead,
      Effect.result,
    )

    yield* Deferred.succeed(release, undefined)

    const restored = yield* stream.pipe(
      Stream.filter(
        (snapshot) =>
          snapshot.status === 'Done' &&
          snapshot.timeline.some((entry) => entry._tag === 'Message' && entry.text === finalText),
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

    yield* rpc.SubmitThreadInput(request)

    const saved = yield* rpc.GetThread({ id })

    const watchingRead = yield* Deferred.make<void>()

    const readObserver = yield* stream.pipe(
      Stream.tap(() => Deferred.succeed(watchingRead, undefined)),
      Stream.filter(({ status }) => status === 'Idle'),
      Stream.runHead,
      Effect.forkChild,
    )

    yield* Deferred.await(watchingRead)

    const metadata = yield* Effect.gen(function* () {
      const headers = { authorization, [threadMetadataHeader]: '1' }

      const pull = yield* Stream.toPull(
        workspaceStream(url, (client) => client.WatchThread({ id }, { headers })),
      )

      const [initial] = yield* pull

      yield* rpc.MarkThreadRead({ id, sequence: saved.sequence })

      yield* rpc.MarkThreadRead({ id, sequence: saved.sequence - 1 })

      const [update] = yield* pull

      return { initial: initial._tag, update }
    }).pipe(Effect.scoped)

    const read = Option.getOrThrow(yield* Fiber.join(readObserver))

    const workspace = yield* workspaceStream(url, (live) =>
      live.WatchWorkspace(undefined, { headers: { authorization } }),
    ).pipe(Stream.runHead, Effect.map(Option.getOrThrow))

    const readSummary = workspace.threads.find((thread) => thread.id === id)

    const later = { id, inputId: InputId.make('later-input'), text: 'Check the note again.' }

    yield* rpc.SubmitThreadInput(later)

    yield* Deferred.await(atLater)

    const retriedDuringLater = yield* rpc.SubmitThreadInput(request)
    const changed = { ...request, text: 'A different message.' }
    const changedDuringLater = yield* rpc.SubmitThreadInput(changed).pipe(Effect.result)

    const failureObserver = yield* stream.pipe(
      Stream.filter((snapshot) => snapshot.status === 'Failed'),
      Stream.runHead,
      Effect.forkChild,
    )

    const patching = yield* Deferred.make<void>()
    const frameTags = new Set<ThreadFrame['_tag']>()

    const patchedFailure = yield* workspaceStream(url, (client) =>
      client.WatchThread({ id }, { headers: { authorization, [threadPatchHeader]: '1' } }),
    ).pipe(
      Stream.scan(noTimeline, (held, frame) => {
        frameTags.add(frame._tag)

        if (frame._tag === 'Detail') {
          return frame.thread
        }

        return frame._tag === 'Patch'
          ? { ...frame.thread, timeline: patchTimeline(held.timeline, frame.timeline) ?? [] }
          : held
      }),
      Stream.tap(() => (frameTags.size > 0 ? Deferred.succeed(patching, undefined) : Effect.void)),
      Stream.filter(({ status }) => status === 'Failed'),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.forkChild,
    )

    yield* Deferred.await(patching)

    yield* Deferred.succeed(failLater, undefined)

    const failedRun = Option.getOrThrow(yield* Fiber.join(failureObserver))
    const patchedRun = yield* Fiber.join(patchedFailure)
    const changedAfterRun = yield* rpc.SubmitThreadInput(changed).pipe(Effect.result)
    const pausedUpdate = yield* rpc.UpdateThreadSettings({ id, ...settings }).pipe(Effect.result)
    const pausedSettings = yield* rpc.GetThread({ id })
    const heldAfterFailure = yield* withThreadLock(database, id, Effect.void).pipe(Effect.result)

    const freshServer = yield* serveWorkspace({
      port: 0,
      token: access,
      workspace: localWorkspace(database),
      folders: previewProjectFolders,
    })

    const freshRpc = yield* httpClient(freshServer.url)
    const persistedFailure = yield* freshRpc.GetThread({ id })

    const readOnlyUpdate = yield* freshRpc
      .UpdateThreadSettings({ id, ...settings })
      .pipe(Effect.result)

    yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('resume-input'), text: 'Try again.' })

    const cleared = yield* stream.pipe(
      Stream.filter(
        (snapshot) =>
          snapshot.status === 'Done' &&
          snapshot.timeline.some(
            (entry) => entry._tag === 'Message' && entry.text === recoveredText,
          ),
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

    const settled = (text: string) =>
      watch(url, commandThread, authorization).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot.status === 'Done' &&
            snapshot.timeline.some((entry) => entry._tag === 'Message' && entry.text === text),
        ),
        Stream.runHead,
      )

    yield* rpc.SubmitThreadInput({
      id: commandThread,
      inputId: InputId.make('start-command'),
      text: 'Start the command.',
    })

    yield* settled('Started the command.')

    yield* rpc.SubmitThreadInput({
      id: commandThread,
      inputId: InputId.make('poll-command'),
      text: 'Send the payload.',
    })

    const commandOutput = yield* Deferred.await(polled)

    yield* settled('Collected the output.')

    const events = yield* Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    const receipts = events.filter(
      (event) => event._tag === 'InputQueued' && event.inputId === request.inputId,
    )

    return {
      initial,
      blocked,
      blockedThroughAlias,
      activeUpdate,
      activeSettings,
      pausedUpdate,
      pausedSettings,
      nextRequest: provider.requestAt(2),
      refreshed,
      retriedDuringLater,
      changedDuringLater,
      failedRun,
      patchedRun,
      frameTags,
      persistedFailure,
      readOnlyUpdate,
      changedAfterRun,
      heldAfterFailure,
      cleared,
      commandOutput,
      accepted,
      active,
      busy,
      repeated,
      unauthorized,
      restored,
      saved,
      metadata,
      read,
      readSummary,
      receipts,
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<ReturnType<typeof scenario>>

beforeAll(async () => {
  observed = await start.pipe(
    Effect.flatMap(scenario),
    Effect.provideService(Scope.Scope, scope),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  )
})

afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)))

test('rejects a browser send while the terminal owns the thread lock', () => {
  expect(failure(observed.blocked)).toMatchObject({ _tag: 'WorkspaceError', reason: 'Busy' })
  expect(failure(observed.busy)).toMatchObject({ _tag: 'WorkspaceError', reason: 'Busy' })

  expect(failure(observed.blockedThroughAlias.submit)).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'Busy',
  })
})

test('returns a saved receipt during a later run and rejects changed text for that input', () => {
  expect(observed.retriedDuringLater).toBe(originalInput)

  for (const result of [observed.changedDuringLater, observed.changedAfterRun]) {
    expect(failure(result)).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidInput' })
  }

  expect(observed.receipts).toEqual([
    expect.objectContaining({ inputId: originalInput, text: 'Read the saved note.' }),
  ])
})

test('streams a speed-only change and runs with the saved settings', () => {
  expect(observed.refreshed).toEqual(['standard', 'fast'])
  expect(observed.nextRequest).toMatchObject(fastSettings)
})

test('rejects changes while the thread lock is held, a run is active, or a run is paused', () => {
  expect(failure(observed.blockedThroughAlias.settings)).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'Busy',
  })

  expect(failure(observed.activeUpdate)).toMatchObject({
    _tag: 'ThreadSettingsError',
    reason: 'OpenRun',
  })

  expect(observed.activeSettings).toMatchObject({ ...fastSettings, status: 'Running' })

  expect(failure(observed.pausedUpdate)).toMatchObject({
    _tag: 'ThreadSettingsError',
    reason: 'OpenRun',
  })

  expect(observed.pausedSettings).toMatchObject({ ...fastSettings, status: 'Failed' })
})

test('keeps a failed run until the next browser send', () => {
  expect(observed.failedRun.status).toBe('Failed')

  expect(failure(observed.heldAfterFailure)).toMatchObject({
    _tag: 'ThreadLockError',
    reason: 'Busy',
  })

  expect(observed.cleared.status).toBe('Done')
  expect(observed.cleared.failure).toBeUndefined()
})

test('a read-only server reads the saved failure and refuses settings changes', () => {
  expect(failure(observed.readOnlyUpdate)).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'ReadOnly',
  })

  expect(observed.persistedFailure).toMatchObject({
    status: 'Failed',
    failure: observed.failedRun.failure,
    runId: observed.failedRun.runId,
  })
})

const replacementSettings = { model: 'claude-fixture', thinking: 'high', speed: 'fast' } as const

const settingsAcrossRestarts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-settings-' })
  const database = join(cwd, 'threads.sqlite')
  const catalog = threadCatalogLayer(database)

  const id = yield* ThreadCatalog.use((threads) =>
    threads.create({ cwd, systemPrompt: 'Fixture prompt', ...settings, account: 'stub-account' }),
  ).pipe(Effect.provide(catalog))

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('ask', 'fixture-question', { questions: [{ question: 'Which color?' }] }),
        responseEnded('ToolUse'),
      ),
  ])

  const providers = Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (scripted) => ({
      ...scripted,
      models: [
        ...scripted.models,
        {
          id: 'claude-fixture',
          name: 'Claude fixture',
          provider: 'Claude',
          thinkingLevels: ['high'],
          speeds: ['standard', 'fast'],
          imageInput: false,
          contextWindow: 1024,
        },
      ],
    })),
  ).pipe(Layer.provide(provider.layer))

  const serve = () =>
    serveWorkspace({
      port: 0,
      token: access,
      workspace: localWorkspace(database, catalog),
      folders: previewProjectFolders,
      execution: threadExecutionLayer(database, () => providers, catalog).pipe(
        Layer.provide(BunServices.layer),
      ),
    })

  const before = yield* Effect.gen(function* () {
    const { url } = yield* serve()
    const rpc = yield* httpClient(url)

    const missing = yield* rpc
      .UpdateThreadSettings({ id: ThreadId.make('missing'), ...settings })
      .pipe(Effect.result)

    using reader = new Database(database, { readonly: true })

    const eventTable = reader
      .query("SELECT name FROM sqlite_schema WHERE name = 'thread_events'")
      .values()

    const invalid = yield* Effect.forEach(
      [{ model: 'unknown' }, { thinking: 'high' }, { speed: 'ultrafast' }],
      (change) => rpc.UpdateThreadSettings({ id, ...settings, ...change }).pipe(Effect.result),
    )

    const unchanged = yield* rpc.GetThread({ id })

    yield* rpc.UpdateThreadSettings({ id, model: 'claude-fixture', thinking: 'high' })

    const partial = yield* rpc.GetThread({ id })

    yield* rpc.UpdateThreadSettings({ id, speed: 'fast' })

    return { missing, eventTable, invalid, unchanged, partial }
  }).pipe(Effect.scoped)

  const restarted = yield* Effect.gen(function* () {
    const { url } = yield* serve()
    const rpc = yield* httpClient(url)
    const saved = yield* rpc.GetThread({ id })

    yield* rpc.SubmitThreadInput({
      id,
      inputId: InputId.make('ask-color'),
      text: 'Ask me for a color.',
    })

    yield* watch(url, id, authorization).pipe(
      Stream.filter(({ status }) => status === 'Waiting'),
      Stream.runHead,
    )

    return { saved, providerRequest: provider.requestAt(0) }
  }).pipe(Effect.scoped)

  const { url } = yield* serve()
  const rpc = yield* httpClient(url)
  const waitingUpdate = yield* rpc.UpdateThreadSettings({ id, ...settings }).pipe(Effect.result)
  const waiting = yield* rpc.GetThread({ id })

  const retryAndReject = Effect.all({
    unchanged: rpc.UpdateThreadSettings({ id, ...replacementSettings }).pipe(Effect.result),
    invalid: rpc
      .UpdateThreadSettings({ id, ...replacementSettings, model: 'unknown' })
      .pipe(Effect.result),
  })

  const unlocked = yield* retryAndReject
  const locked = yield* withThreadLock(database, id, retryAndReject)

  return { ...before, ...restarted, waitingUpdate, waiting, unlocked, locked }
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

describe('thread settings across server restarts', () => {
  let observed: Effect.Success<typeof settingsAcrossRestarts>

  beforeAll(async () => {
    observed = await Effect.runPromise(settingsAcrossRestarts)
  })

  test('returns NotFound without initializing history for a missing thread', () => {
    expect(failure(observed.missing)).toMatchObject({ _tag: 'WorkspaceError', reason: 'NotFound' })
    expect(observed.eventTable).toEqual([])
  })

  test('accepts unchanged settings on an open run with or without a lock holder', () => {
    expect(observed.unlocked.unchanged).toEqual(Result.succeed(undefined))
    expect(observed.locked.unchanged).toEqual(Result.succeed(undefined))
  })

  test('gives an open run precedence over an invalid selection with or without a lock holder', () => {
    for (const { invalid } of [observed.unlocked, observed.locked]) {
      expect(failure(invalid)).toMatchObject({ _tag: 'ThreadSettingsError', reason: 'OpenRun' })
    }
  })

  test('rejects unsupported model, thinking, and speed without saving', () => {
    expect(observed.invalid.map(failure)).toEqual([
      expect.objectContaining({ _tag: 'ThreadSettingsError', reason: 'InvalidModel' }),
      expect.objectContaining({ _tag: 'ThreadSettingsError', reason: 'InvalidThinking' }),
      expect.objectContaining({ _tag: 'ThreadSettingsError', reason: 'InvalidSpeed' }),
    ])

    expect(observed.unchanged).toMatchObject(settings)
  })

  test('changes only the settings that an update names', () => {
    expect(observed.partial).toMatchObject({ ...replacementSettings, speed: 'standard' })
    expect(observed.saved).toMatchObject(replacementSettings)
  })

  test('clears the preferred account when an update moves the thread to another provider', () => {
    expect(observed.unchanged.account).toBe('stub-account')
    expect(observed.partial.account).toBeUndefined()
    expect(observed.saved.account).toBeUndefined()
  })

  test('uses the updated settings for the first run after restart', () => {
    expect(observed.saved).toMatchObject({ ...replacementSettings, status: 'Idle' })
    expect(observed.providerRequest).toMatchObject(replacementSettings)
  })

  test('rejects changes to a waiting thread after its runner exits', () => {
    expect(failure(observed.waitingUpdate)).toMatchObject({
      _tag: 'ThreadSettingsError',
      reason: 'OpenRun',
    })

    expect(observed.waiting).toMatchObject({ ...replacementSettings, status: 'Waiting' })
  })
})

const terminalFailure = (reason: 'BillingRestricted' | 'AccountChanged') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-failed-run-' })
    const database = join(directory, 'threads.sqlite')

    const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.create({
        cwd: directory,
        systemPrompt: 'Fixture system prompt.',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      }),
    ).pipe(Effect.provide(threadCatalogLayer(database)))

    const resumed = yield* Deferred.make<void>()

    const provider = scriptedProvider([
      () =>
        Stream.fail(
          new ProviderError({
            reason,
            message: 'Raw provider response.',
            recordedMessage: 'The provider declined this run.',
          }),
        ),
      () => hold(resumed),
    ])

    const workspace = localWorkspace(database)

    const serve = () =>
      serveWorkspace({
        port: 0,
        token: access,
        workspace,
        folders: previewProjectFolders,
        execution: threadExecutionLayer(database, () => provider.layer).pipe(
          Layer.provide(BunServices.layer),
        ),
      })

    yield* Effect.gen(function* () {
      const { url } = yield* serve()
      const rpc = yield* httpClient(url)

      yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('fail'), text: 'Start the run.' })

      yield* watch(url, id, authorization).pipe(
        Stream.filter((snapshot) => snapshot.status === 'Failed' && snapshot.runId === undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      )
    }).pipe(Effect.scoped)

    const { url } = yield* serve()
    const rpc = yield* httpClient(url)
    const restarted = yield* rpc.GetThread({ id })

    const events = yield* Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('continue'), text: 'Try again.' })

    yield* Deferred.await(resumed)

    const accepted = yield* Effect.flatMap(WorkspaceReader, (reader) =>
      reader.GetThread({ id }),
    ).pipe(Effect.provide(workspace))

    return { restarted, ended: events.at(-1), accepted }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

describe.each(['BillingRestricted', 'AccountChanged'] as const)('%s', (reason) => {
  let observed: Effect.Success<ReturnType<typeof terminalFailure>>

  beforeAll(async () => {
    observed = await Effect.runPromise(terminalFailure(reason))
  })

  test('shows a failure after restart until the next input is accepted', () => {
    expect(observed.restarted.status).toBe('Failed')

    expect(observed.restarted.failure).toEqual({
      reason,
      message: 'The provider declined this run.',
    })

    expect(observed.restarted.runId).toBeUndefined()

    expect(observed.ended).toMatchObject({
      _tag: 'RunEnded',
      failure: { reason, message: 'The provider declined this run.' },
    })

    expect(observed.accepted.status).toBe('Running')
    expect(observed.accepted.failure).toBeUndefined()
  })
})

test('keeps one durable input across repeated sends and streams committed work after reconnect', () => {
  expect(observed.initial.timeline).toEqual([])
  expect(observed.accepted).toBe(originalInput)
  expect(observed.repeated).toBe(originalInput)
  expect(observed.receipts).toHaveLength(1)
  expect(observed.active.status).toBe('Running')

  expect(observed.active.timeline).toContainEqual(
    expect.objectContaining({
      _tag: 'Work',
      steps: [expect.objectContaining({ _tag: 'Tool', name: 'read', status: 'Completed' })],
    }),
  )

  expect(observed.restored.timeline).toEqual(observed.saved.timeline)

  expect(
    observed.saved.timeline
      .filter((entry) => entry._tag === 'Message')
      .map(({ role, text }) => [role, text]),
  ).toEqual([
    ['User', 'Read the saved note.'],
    ['Assistant', 'Saved the requested answer.'],
  ])
})

test('marks the observed sequence read in the list and live detail despite a stale acknowledgement', () => {
  expect(observed.saved.status).toBe('Done')
  expect(observed.read.status).toBe('Idle')
  expect(observed.readSummary?.status).toBe('Idle')
  expect(observed.read.sequence).toBe(observed.saved.sequence)
})

test('a watch opting into patches rebuilds the timeline of a full detail', () => {
  expect(observed.patchedRun.timeline).toEqual(observed.failedRun.timeline)
  expect([...observed.frameTags]).toContain('Patch')
})

test('a watch opting into metadata receives only the status change after its initial detail', () => {
  expect(observed.metadata).toEqual({
    initial: 'Detail',
    update: {
      _tag: 'Metadata',
      id: observed.saved.id,
      sequence: observed.saved.sequence,
      status: 'Idle',
    },
  })
})

test('keeps a command session open for the next browser run in the same thread', () => {
  expect(observed.commandOutput).toContain('collected:payload')
})

test('requires a valid access token inside the WebSocket RPC', () => {
  expect(failure(observed.unauthorized)).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'Unauthorized',
  })
})
