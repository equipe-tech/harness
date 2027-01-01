import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ReportSchemaUpdate } from '@harness/agent-loop/schema-update'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import {
  accessTokenFile,
  ServerState,
  serverOwnerFile,
  serverStateFile,
  sessionKeyFile,
} from '@harness/contracts/server-state'
import { serverTraceFile } from '@harness/contracts/server-trace'
import { workspaceEnvironment } from '@harness/contracts/workspace-environment'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { makeRunProviders } from '@harness/thread-runtime/provider-runtime'
import {
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import {
  Config,
  Console,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
} from 'effect'
import type { PlatformError } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { sessionKeyLength } from './browser-session.ts'
import { activeWork, continuableWaits } from './continuable-waits.ts'
import { loadEnvironmentId } from './environment-identity.ts'
import { foregroundQuit } from './foreground-quit.ts'
import { GitHubCliUpdates } from './github-cli-updates.ts'
import { GitHubConnection } from './github-connection.ts'
import { GitHubPreviews } from './github-previews.ts'
import { GitHubPullRequests } from './github-pull-requests.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { makeInterruptedRuns, RunHolds } from './interrupted-runs.ts'
import { displaySleep, keepAwake, systemSleep } from './keep-awake.ts'
import { localDatabase } from './local-connection.ts'
import { mentionSourcesLayer } from './mention-sources.ts'
import { NamingStore } from './naming-settings.ts'
import { readPrivateFile, requirePrivateDirectory } from './private-file.ts'
import { ProjectCreation } from './project-creation.ts'
import { localProjectFolders } from './project-folders.ts'
import { ProviderAccounts } from './provider-accounts.ts'
import { makeUsageSync } from './provider-usage-sync.ts'
import { pullRequestsLayer } from './pull-request-service.ts'
import { makeRenameBranch } from './rename-branch.ts'
import { Rooms } from './rooms.ts'
import { ServerStatusReader } from './server-status.ts'
import type { LaunchMode } from './server-status.ts'
import { makeServerTrace, TraceRetention } from './server-trace.ts'
import type { ServerTrace } from './server-trace.ts'
import { watchServerVitals } from './server-vitals.ts'
import { serveWorkspace } from './server.ts'
import { serviceStatus } from './service-manager.ts'
import { awaitServiceStop } from './service-stop.ts'
import { sideChatsLayer } from './side-chats.ts'
import { listSkills } from './skills.ts'
import { archiveGraceMs, ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { ThreadGroupStore } from './thread-group-store.ts'
import { ThreadLifecycleStore } from './thread-lifecycle.ts'
import { residentThread } from './thread-lookup.ts'
import { automaticThreadTitle } from './thread-naming.ts'
import type { NameSuggestion } from './thread-naming.ts'
import { ThreadOrganization, threadOrganizationLayer } from './thread-organization.ts'
import { makeThreadRequests } from './thread-requests.ts'
import { UsageHistory } from './usage-history.ts'
import { transcriptFolders } from './usage-transcript-files.ts'
import { WorkerLimitStore } from './worker-limit-settings.ts'
import { WorkspaceMaintenance } from './workspace-maintenance.ts'
import { WorkspaceMemory } from './workspace-memory.ts'
import { makeWorkspaceNaming } from './workspace-name-generation.ts'
import { localWorkspace } from './workspace.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

class ServerOwnershipError extends Data.TaggedError('ServerOwnershipError')<{
  readonly database: string
  readonly reason: 'Owned' | 'Unavailable'
}> {
  override get message() {
    return this.reason === 'Owned'
      ? `Another Harness server already owns ${this.database}.`
      : `Could not take ownership of ${this.database}.`
  }
}

export const serverPort = Config.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
  'HARNESS_PORT',
).pipe(Config.withDefault(9411))

declare const HARNESS_DESKTOP_BUILD: string

export const desktopBuild =
  typeof HARNESS_DESKTOP_BUILD === 'string' ? HARNESS_DESKTOP_BUILD : undefined

const encodeState = Schema.encodeEffect(Schema.fromJsonString(ServerState))

const publish = Effect.fnUntraced(function* (
  database: string,
  address: {
    readonly url: URL
    readonly socket: string
    readonly environment: ReturnType<typeof workspaceEnvironment>
  },
  token: string,
) {
  const fs = yield* FileSystem.FileSystem
  const tokenFile = accessTokenFile(database)
  const stateFile = serverStateFile(database)
  const draft = `${stateFile}.draft`

  const create = (file: string, content: string) =>
    Effect.andThen(
      fs.remove(file, { force: true }),
      fs.writeFileString(file, content, { mode: 0o600, flag: 'wx' }),
    )

  yield* Effect.addFinalizer(() =>
    Effect.forEach([stateFile, tokenFile, draft], (file) => fs.remove(file, { force: true }), {
      discard: true,
    }).pipe(Effect.ignore),
  )

  yield* create(tokenFile, token)

  yield* create(
    draft,
    yield* encodeState({
      pid: process.pid,
      url: address.url.href,
      socket: address.socket,
      threadSession: true,
      environment: address.environment,
      ...(desktopBuild && { desktopBuild }),
    }),
  )

  yield* fs.rename(draft, stateFile)
})

const loadSessionKey = Effect.fnUntraced(function* (database: string) {
  const fs = yield* FileSystem.FileSystem
  const file = sessionKeyFile(database)

  const saved = yield* readPrivateFile(file).pipe(
    Effect.map(Option.some),
    Effect.catchTag('UntrustedServerFile', (untrusted) =>
      requirePrivateDirectory(dirname(file)).pipe(
        Effect.mapError(() => untrusted),
        Effect.as(Option.none<Uint8Array>()),
      ),
    ),
    Effect.catchIf(
      (error) => error._tag === 'PlatformError' && error.reason._tag === 'NotFound',
      () => Effect.succeedNone,
    ),
  )

  if (Option.isSome(saved) && saved.value.length === sessionKeyLength) {
    return saved.value
  }

  const created = crypto.getRandomValues(new Uint8Array(sessionKeyLength))

  yield* fs.remove(file, { force: true })

  yield* fs.writeFile(file, created, { mode: 0o600, flag: 'wx' })

  return created
})

const socketPathBytes = 103

const privateSocket = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = tmpdir()
  const prefix = 'harness-'
  const name = 'server.sock'
  const path = join(root, `${prefix}XXXXXX`, name)
  const compatible = path.length <= socketPathBytes && /^\/[\w./~-]+$/u.test(path)
  const directory = compatible || process.platform === 'win32' ? root : '/tmp'

  return join(yield* fs.makeTempDirectoryScoped({ directory, prefix }), name)
})

const serve = Effect.fnUntraced(function* (
  database: string,
  trace: ServerTrace,
  mode: LaunchMode,
  key: Uint8Array,
  quitting: () => boolean,
  makeProviders: typeof makeRunProviders,
  loopback: 'Direct' | 'Forwarded',
) {
  const fs = yield* FileSystem.FileSystem
  const port = yield* serverPort
  const socket = yield* privateSocket
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`
  const { providers, naming: namingProviders } = yield* makeProviders(homedir())
  const provider = Context.get(yield* Layer.build(providers(homedir())), ModelProvider)
  const { models } = provider
  const { usage, invalidate } = yield* makeUsageSync(database, provider)

  const accounts = (provider.accounts?.() ?? Effect.succeed([])).pipe(
    Effect.orElseSucceed(() => []),
  )

  const accountsAt = (cwd?: string) =>
    cwd === undefined
      ? accounts
      : Effect.flatMap(
          ModelProvider,
          (source) => source.accounts?.(undefined, { refresh: true }) ?? Effect.succeed([]),
        ).pipe(
          Effect.provide(providers(cwd)),
          Effect.orElseSucceed(() => []),
        )

  const catalogContext = yield* Layer.build(threadCatalogLayer(database, 'Resident'))
  const catalog = Layer.succeedContext(catalogContext)

  const threads = Context.get(catalogContext, ThreadCatalog)
  const interrupted = yield* makeInterruptedRuns(database, quitting)
  const environmentId = yield* loadEnvironmentId(database)
  const authority = yield* makeThreadAuthority
  const requests = yield* makeThreadRequests(database, authority, residentThread(threads))

  const namingContext = yield* Layer.build(NamingStore.sqlite(database))
  const naming = Layer.succeedContext(namingContext)
  const namingStore = Context.get(namingContext, NamingStore)
  const suggestWorkspaceName = makeWorkspaceNaming(namingProviders)

  const suggest: NameSuggestion = (request) =>
    namingStore.get.pipe(
      Effect.flatMap(({ automaticTitles, namingModel }) =>
        request.kind === 'branch' || automaticTitles
          ? suggestWorkspaceName({ ...request, namingModel })
          : Effect.succeed(null),
      ),
      Effect.orElseSucceed(() => null),
    )

  const titleOnHandoff = automaticThreadTitle(threads.organization, suggest, (cwd) =>
    listSkills(fs, cwd, homedir()),
  )

  const reclaim = yield* Layer.build(
    worktreeReclaimLayer(undefined, archiveGraceMs).pipe(
      Layer.provide([catalog, BunServices.layer]),
    ),
  )

  const worktrees = Context.get(reclaim, WorktreeReclaim)
  const renameBranch = makeRenameBranch(threads, worktrees)
  const tools = yield* runtimeToolDefinitions(database, models, renameBranch)

  yield* Effect.forkScoped(
    worktrees.reclaimIdle.pipe(
      Effect.andThen(Effect.forever(Effect.andThen(Effect.sleep('1 hour'), worktrees.scheduled))),
    ),
  )

  const archive = threadArchiveLayer(authority, archiveGraceMs).pipe(
    Layer.provide([catalog, Layer.succeedContext(reclaim), BunServices.layer]),
  )

  const deletion = threadDeletionLayer(authority).pipe(
    Layer.provide([
      catalog,
      Layer.succeedContext(reclaim),
      Layer.succeed(TraceRetention, trace),
      BunServices.layer,
    ]),
  )

  const sideChats = sideChatsLayer(database, authority, providers).pipe(
    Layer.provide([catalog, Layer.succeed(TraceRetention, trace)]),
  )

  const folders = localProjectFolders(models, accountsAt).pipe(
    Layer.provide([catalog, BunServices.layer]),
  )

  const execution = threadExecutionLayer(
    database,
    authority,
    providers,
    catalog,
    homedir(),
    titleOnHandoff,
    tools.loop,
    { models, usage },
    worktrees.recovery,
    requests.service,
  ).pipe(
    Layer.tap((context) => {
      const { working, changes } = Context.get(context, ThreadExecution)

      const active = activeWork(working, continuableWaits(database), changes)

      return Effect.andThen(
        Effect.forkScoped(keepAwake(active, systemSleep)),
        Effect.forkScoped(keepAwake(working, displaySleep)),
      )
    }),
    Layer.provide([BunServices.layer, Layer.succeed(RunHolds, { held: interrupted.held })]),
  )

  const creation = threadCreationLayer(providers, undefined, homedir(), suggest).pipe(
    Layer.provide([catalog, Layer.succeedContext(reclaim), BunServices.layer]),
  )

  const organization = threadOrganizationLayer(database).pipe(
    Layer.provide([catalog, Layer.succeedContext(reclaim), BunServices.layer]),
  )

  const runtime = yield* Layer.build(
    Layer.mergeAll(creation, archive, organization).pipe(Layer.provideMerge(execution)),
  )

  const rooms = yield* requests.connect().pipe(Effect.provideContext(runtime))

  const server = yield* serveWorkspace({
    environmentId,
    port,
    loopback,
    token: Redacted.make(token),
    sessionKey: key,
    status: ServerStatusReader.layer(
      mode,
      serviceStatus(database).pipe(Effect.provide(BunServices.layer)),
      trace.latestVitals,
    ),
    workspace: localWorkspace(database, authority, catalog, { models, tools, accounts, usage }),
    folders,
    naming,
    memory: Layer.succeed(WorkspaceMemory, threads.memory),
    lifecycle: ThreadLifecycleStore.layer(database, authority),
    threadGroups: ThreadGroupStore.sqlite(database),
    rooms: Layer.succeed(Rooms, rooms),
    workerLimit: WorkerLimitStore.sqlite(database),
    sources: mentionSourcesLayer(homedir()).pipe(
      Layer.provide([catalog, Layer.succeedContext(reclaim), BunServices.layer]),
    ),
    execution: Layer.succeed(ThreadExecution, Context.get(runtime, ThreadExecution)),
    creation: Layer.succeed(ThreadCreation, Context.get(runtime, ThreadCreation)),
    archive: Layer.succeed(ThreadArchive, Context.get(runtime, ThreadArchive)),
    maintenance: WorkspaceMaintenance.layer(authority).pipe(
      Layer.provide([catalog, Layer.succeedContext(reclaim), BunServices.layer]),
    ),
    deletion,
    sideChats,
    organization: Layer.succeed(ThreadOrganization, Context.get(runtime, ThreadOrganization)),
    accounts: ProviderAccounts.fromControls(provider.accountControls ?? [], invalidate),
    github: GitHubConnection.layer.pipe(Layer.provide(BunServices.layer)),
    gitHubCli: GitHubCliUpdates.layer.pipe(
      Layer.provide([BunServices.layer, FetchHttpClient.layer]),
    ),
    repositories: GitHubRepositories.layer.pipe(
      Layer.provide([folders, catalog, BunServices.layer]),
    ),
    previews: GitHubPreviews.layer.pipe(Layer.provide([catalog, BunServices.layer])),
    pullRequests: pullRequestsLayer(database, authority).pipe(
      Layer.provide([
        GitHubPullRequests.layer.pipe(Layer.provide(BunServices.layer)),
        BunServices.layer,
      ]),
    ),
    usageHistory: UsageHistory.layer({
      database,
      folders: yield* transcriptFolders(homedir()),
    }).pipe(Layer.provide([FetchHttpClient.layer, BunServices.layer])),
    projects: ProjectCreation.layer.pipe(Layer.provide([folders, BunServices.layer])),
    socket,
  })

  yield* publish(
    database,
    { url: server.url, socket, environment: workspaceEnvironment(environmentId) },
    token,
  )

  yield* Effect.forkScoped(interrupted.resume(Context.get(runtime, ThreadExecution)))

  return { ...server, socket }
})

export const withLocalServer = Effect.fnUntraced(function* <A, R>(
  use: (
    url: URL,
    link: Redacted.Redacted<string>,
    socket: string,
  ) => Effect.Effect<A, PlatformError.PlatformError, R>,
  mode: LaunchMode = 'Foreground',
  reportUpdate: (updating: boolean) => Effect.Effect<void> = () => Effect.void,
  quitting: () => boolean = () => false,
  makeProviders = makeRunProviders,
  loopback: 'Direct' | 'Forwarded' = 'Direct',
) {
  const fs = yield* FileSystem.FileSystem
  const database = yield* localDatabase

  yield* fs.makeDirectory(dirname(database), { recursive: true, mode: 0o700 })

  return yield* SqliteFileLock.use((owner) =>
    owner.exclusive(() =>
      Effect.scoped(
        Effect.gen(function* () {
          const trace = yield* makeServerTrace(serverTraceFile(database))

          yield* Effect.forkScoped(watchServerVitals(trace, dirname(database)))

          const key = yield* loadSessionKey(database)

          const workers = yield* Layer.build(residentDatabaseWorkers(database))

          const server = yield* serve(
            database,
            trace,
            mode,
            key,
            quitting,
            makeProviders,
            loopback,
          ).pipe(
            Effect.provideContext(workers),
            Effect.provideService(ReportSchemaUpdate, reportUpdate),
            Effect.withTracer(trace.tracer),
          )

          if (server.pairingLink === undefined) {
            return yield* Effect.die('Local server started without browser authentication')
          }

          return yield* use(server.url, Redacted.make(yield* server.pairingLink), server.socket)
        }),
      ),
    ),
  ).pipe(
    Effect.provide(SqliteFileLock.layer(serverOwnerFile(database), 0)),
    Effect.catchTag('SqliteFileLockError', ({ reason }) =>
      Effect.fail(
        new ServerOwnershipError({
          database,
          reason: reason === 'Timeout' ? 'Owned' : 'Unavailable',
        }),
      ),
    ),
  )
})

const foreground = (use: Parameters<typeof withLocalServer<void, FileSystem.FileSystem>>[0]) =>
  Effect.gen(function* () {
    const quit = yield* foregroundQuit(serviceStatus(yield* localDatabase))

    return yield* withLocalServer(use, 'Foreground', undefined, quit)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

export const runQuietServer = foreground((_url, _link, socket) => awaitServiceStop(socket))

export const runLocalServer = foreground((url, link) =>
  Effect.gen(function* () {
    yield* Console.log(`Harness: ${url}`)

    yield* Console.log(`Pairing link: ${Redacted.value(link)}`)

    return yield* Effect.never
  }),
)
