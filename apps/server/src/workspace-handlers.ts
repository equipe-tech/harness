import type { GitHubPreview, GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import type { ProviderName, ProviderUsage } from '@harness/contracts/provider-account'
import { workspaceRecoverySpan } from '@harness/contracts/server-trace'
import { joinsGroup } from '@harness/contracts/thread-placement'
import {
  threadFailureReadHeader,
  threadMetadataHeader,
  threadPartsHeader,
  threadPatchHeader,
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  workspaceSyncHeader,
  WorktreeOutcome,
} from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { workspaceResumeHeader } from '@harness/contracts/workspace-sync'
import { Effect, Layer, Stream } from 'effect'
import { RateLimiter } from 'effect/persistence'

import { backgroundWatch, deleteBackgroundCommand } from './background-watch.ts'
import { NodeSession } from './browser-session.ts'
import { GitHubCliUpdates } from './github-cli-updates.ts'
import { GitHubConnection, listForGitHubLogin } from './github-connection.ts'
import { GitHubPreviews } from './github-previews.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { olderClient } from './legacy-thread-requests.ts'
import { MentionSources } from './mention-sources.ts'
import { NamingStore } from './naming-settings.ts'
import { ProjectCreation } from './project-creation.ts'
import { ProjectFolders } from './project-folders.ts'
import { ProviderAccounts } from './provider-accounts.ts'
import { PullRequests } from './pull-requests.ts'
import { nodeProjectCheckout, remoteCheckout } from './remote-project.ts'
import { roomHandlers, roomWatches } from './room-handlers.ts'
import { Rooms } from './rooms.ts'
import { ServerStatusReader } from './server-status.ts'
import { showsSideChats, sideChatHandlers } from './side-chat-handlers.ts'
import { SideChats } from './side-chats.ts'
import { terminalHandlers, terminalWatches } from './terminal-handlers.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadDeletion } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadGroupStore } from './thread-group-store.ts'
import { ThreadLifecycleStore } from './thread-lifecycle.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { sendInParts } from './thread-parts.ts'
import { makeThreadWatchReads, watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'
import { UsageHistory } from './usage-history.ts'
import { WorkerLimitStore } from './worker-limit-settings.ts'
import { WorkspaceMaintenance } from './workspace-maintenance.ts'
import { WorkspaceMemory } from './workspace-memory.ts'
import { workspaceFrames } from './workspace-stream.ts'
import { makeWorkspaceFeed } from './workspace-watch.ts'
import { WorkspaceReader } from './workspace.ts'

const defaultQuota = (usage: ProviderUsage, provider: ProviderName) => {
  const connected = usage.accounts.filter((account) => account.provider === provider)

  const selected =
    connected.find(({ windows }) => !windows?.some(({ usedPercent }) => usedPercent === 100)) ??
    connected[0]

  return selected?.windows?.toSorted(
    (a, b) => b.usedPercent - a.usedPercent || b.observedAt - a.observedAt,
  )[0]
}

const draftQuotas = (usage: ProviderUsage) => {
  const Claude = defaultQuota(usage, 'Claude')
  const Codex = defaultQuota(usage, 'Codex')
  const anonymous = usage.accounts.find(({ provider, id }) => provider === 'Claude' && id === '')

  return {
    quotas: { ...(Claude && { Claude }), ...(Codex && { Codex }) },
    ...(anonymous?.windows && { anonymousClaudeWindows: anonymous.windows }),
    accounts: usage.accounts.flatMap(({ provider, id, label, windows }) =>
      id === '' ? [] : [{ provider, id, label, windows: windows ?? [] }],
    ),
  }
}

export const workspaceHandlers = (
  live: boolean,
  port: number,
  prove?: (challenge: string) => Effect.Effect<string | undefined>,
) =>
  Layer.mergeAll(
    WorkspaceRpc.toLayer(
      Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const execution = yield* ThreadExecution
        const status = yield* ServerStatusReader
        const limiter = yield* RateLimiter.make

        const admitReport = limiter.consume({
          key: workspaceRecoverySpan,
          limit: 16,
          window: '1 minute',
          algorithm: 'token-bucket',
          onExceeded: 'fail',
        })

        const folders = yield* ProjectFolders
        const naming = yield* NamingStore
        const memory = yield* WorkspaceMemory
        const lifecycle = yield* ThreadLifecycleStore
        const threadGroups = yield* ThreadGroupStore
        const rooms = yield* Rooms
        const workerLimit = yield* WorkerLimitStore
        const maintenance = yield* WorkspaceMaintenance
        const creation = yield* ThreadCreation
        const archive = yield* ThreadArchive
        const sideChats = yield* SideChats
        const deletion = yield* ThreadDeletion
        const organization = yield* ThreadOrganization
        const accounts = yield* ProviderAccounts
        const github = yield* GitHubConnection
        const gitHubCli = yield* GitHubCliUpdates
        const repositories = yield* GitHubRepositories
        const previews = yield* GitHubPreviews
        const sources = yield* MentionSources
        const pullRequests = yield* PullRequests
        const usageHistory = yield* UsageHistory

        const changed = (id: ThreadId, change: 'Interactive' | 'Read' = 'Interactive') =>
          Effect.sync(() => execution.changes.publish(id, change))

        const noticeItem = (
          { owner, name }: GitHubRemote,
          item: GitHubPreview['item'] | undefined,
        ) => {
          if (item?._tag === 'PullRequest') {
            pullRequests.noticed({ owner, name, number: item.number }, item.state)
          }
        }

        const restoreThreadProject = (id: ThreadId) =>
          folders.restoreThreadProject(id).pipe(Effect.ensuring(rooms.refresh))

        const createThread = Effect.fnUntraced(function* (request: CreateThread) {
          const node = yield* NodeSession

          if (node && !request.remoteProject) {
            return yield* new WorkspaceError({ reason: 'Unauthorized' })
          }

          if (node && (!request.background || !remoteCheckout(request.checkout))) {
            return yield* new WorkspaceError({ reason: 'InvalidInput' })
          }

          const create = !node && request.remoteProject ? creation.retryRemote : creation.create

          return yield* create(request).pipe(Effect.tap(restoreThreadProject), Effect.tap(changed))
        })

        const published = () => Effect.sync(() => execution.changes.publishWorkspace())

        const archiveReceipt = (id: ThreadId) => () => ({
          revision: execution.changes.publishArchive(id),
          worktree: WorktreeOutcome.cases.None.make({}),
        })

        return {
          GetMemory: ({ project }) => memory.read(project),
          ...terminalHandlers(execution.terminals),
          ...sideChatHandlers(sideChats, creation.ensureReady),
          ...roomHandlers(rooms),
          ChangeThreadLifecycle: lifecycle.change,
          GetThreadRules: () => lifecycle.get,
          UpdateThreadRule: ({ change }) =>
            lifecycle
              .update(change)
              .pipe(
                Effect.tap(published),
                Effect.ensuring(change.field === 'coordination' ? rooms.refresh : Effect.void),
              ),
          EditThreadGroup: (request) =>
            threadGroups.group(request).pipe(
              Effect.tap(() => Effect.sync(execution.changes.publishGroups)),
              Effect.ensuring(rooms.refresh),
            ),
          PlaceThreads: (request) =>
            threadGroups.place(request).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  joinsGroup(request)
                    ? execution.changes.publishGroups()
                    : execution.changes.publishWorkspace(),
                ),
              ),
              Effect.ensuring(rooms.refresh),
            ),
          GetWorkerLimit: () => workerLimit.get,
          SetWorkerLimit: ({ limit }) => workerLimit.set(limit),
          GetCheckout: ({ id }) => maintenance.inspect(id),
          RepairCheckout: (request) =>
            maintenance.repair(request).pipe(Effect.ensuring(rooms.refresh)),
          GetStorage: () => maintenance.storage,
          SetStoragePolicy: maintenance.configure,
          CleanStorage: maintenance.clean,
          UpdateMemory: memory.update,
          GetMemoryEvidence: memory.evidence,
          GetServerStatus: () => status.read(port),
          ReportWorkspaceRecovery: ({ cause, outcome, recoveryMs, connectedMs }) =>
            admitReport.pipe(
              Effect.andThen(() =>
                Effect.void.pipe(
                  Effect.withSpan(workspaceRecoverySpan, {
                    root: true,
                    attributes: { cause, outcome, recoveryMs, connectedMs },
                  }),
                ),
              ),
              Effect.ignore,
            ),
          GetThread: (request, { headers }) => {
            const thread = reader.GetThread(request)
            const older = olderClient(headers)

            return older ? Effect.map(thread, older.detail) : thread
          },
          GetThreadSession: reader.GetThreadSession,
          GetThreadOptions: ({ includeAccounts, cwd }) =>
            folders.threadOptions(includeAccounts, cwd),
          GetThreadAlertPreviews: reader.GetThreadAlertPreviews,
          DeleteBackgroundCommand: (request) =>
            deleteBackgroundCommand(
              live ? execution.background : undefined,
              request,
              execution.watches,
            ),
          MarkThreadRead: live
            ? (request) =>
                reader.MarkThreadRead(request).pipe(Effect.tap(changed(request.id, 'Read')))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          UpdateThreadSettings: (request) =>
            execution.updateSettings(request).pipe(Effect.tap(changed(request.id))),
          UploadAttachment: execution.uploadAttachment,
          GetThreadAttachment: reader.GetThreadAttachment,
          GetMessageFile: ({ id, path }) =>
            Effect.gen(function* () {
              const file = yield* organization.getMessageFile(id, path)

              return (yield* NodeSession) ? { ...file, canReveal: false } : file
            }),
          RevealMessageFile: ({ id, path }) => organization.revealMessageFile(id, path),
          SubmitThreadInput: (request) =>
            Effect.gen(function* () {
              yield* creation.ensureReady(request.id)

              const { inputId, started } = yield* sideChats.send(
                request.id,
                execution.submitReply(request, (queued) =>
                  Effect.andThen(
                    queued
                      ? Effect.void
                      : archive.reopen(request.id).pipe(Effect.ensuring(rooms.refresh)),
                    sideChats.resume(request.id),
                  ),
                ),
              )

              if (started) {
                yield* restoreThreadProject(request.id)

                yield* changed(request.id)
              }

              return inputId
            }),
          CancelThreadRun: ({ id, runId }) =>
            execution.cancel(id, runId).pipe(Effect.tap(changed(id))),
          SetQuotaResume: execution.setQuotaResume,
          ContinueWithModel: (request) =>
            sideChats
              .send(request.id, execution.continueWithModel(request))
              .pipe(Effect.tap(changed(request.id))),
          CancelThreadInput: ({ id, inputId }) =>
            execution.cancelInput(id, inputId).pipe(Effect.tap(changed(id))),
          GetNewChat: () =>
            Effect.gen(function* () {
              const data = yield* folders.newChat

              const quotas = yield* reader.GetQuotas(data.accounts).pipe(
                Effect.map(draftQuotas),
                Effect.orElseSucceed(() => ({ quotas: {} })),
              )

              return { ...data, ...quotas }
            }),
          GetProviderUsage: (request) => reader.GetUsage(live && request?.force === true),
          GetUsageReport: usageHistory.report,
          MakeDefaultAccount: accounts.makeDefault,
          SignOutAccount: accounts.signOut,
          GetGitHubStatus: () => github.status,
          GetGitHubCli: () => gitHubCli.status,
          GetGitHubUsage: () => github.usage,
          ListGitHubRepositories: (request) =>
            listForGitHubLogin(github.status, (login) =>
              repositories.list(request?.page === undefined ? login : request),
            )(request),
          CheckGitHubProjectOrigin: repositories.checkOrigin,
          ListGitHubOrganizations: listForGitHubLogin(github.status, repositories.organizations),
          GetThreadGitHubRemote: ({ id }) => previews.remote(id),
          GetGitHubItems: ({ items }) =>
            previews
              .items(items)
              .pipe(
                Effect.tap((found) =>
                  Effect.sync(() =>
                    items.forEach((target, index) => noticeItem(target, found[index]?.item)),
                  ),
                ),
              ),
          GetGitHubPreview: (target) =>
            previews
              .preview(target)
              .pipe(Effect.tap(({ item }) => Effect.sync(() => noticeItem(target, item)))),
          RefreshThreadEnvironment: ({ id }) => pullRequests.refresh(id),
          LinkPullRequest: pullRequests.link,
          UnlinkPullRequest: pullRequests.unlink,
          MarkPullRequestReady: pullRequests.markReady,
          MergePullRequest: pullRequests.merge,
          GetPullRequestDetail: pullRequests.detail,
          GetPullRequestFiles: pullRequests.files,
          GetCheckoutFiles: ({ id }) => pullRequests.checkoutFiles(id),
          ChangePullRequest: pullRequests.change,
          InspectProjectTarget: ({ path }) => folders.inspect(path),
          BrowseFolders: ({ path }) => folders.browse(path),
          AddProject: live
            ? ({ path, expectedOrigin }) =>
                Effect.gen(function* () {
                  if (!(yield* NodeSession)) {
                    return yield* folders.add(path, expectedOrigin)
                  }

                  if (!expectedOrigin) {
                    return yield* new WorkspaceError({ reason: 'InvalidInput' })
                  }

                  return yield* repositories.adopt(path, expectedOrigin)
                }).pipe(Effect.tap(published), Effect.ensuring(rooms.refresh))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          ListProjects: () => folders.list,
          RenameProject: live
            ? ({ path, name }) => folders.rename(path, name).pipe(Effect.tap(published))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          RemoveProject: live
            ? ({ path }) =>
                folders.remove(path).pipe(Effect.tap(published), Effect.ensuring(rooms.refresh))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          GetProjectDefaults: () => folders.defaults,
          GetNamingSettings: () => naming.get,
          UpdateNamingSetting: live
            ? ({ change }) =>
                Effect.gen(function* () {
                  const models =
                    change.field === 'namingModel' && change.value !== null
                      ? (yield* folders.threadOptions(false)).models
                      : []

                  return yield* naming.update(change, models)
                })
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          SetDefaultFolder: live
            ? ({ path }) => folders.setDefaultFolder(path)
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          GetProjectCheckout: ({ project }) =>
            Effect.flatMap(NodeSession, (node) =>
              node
                ? Effect.andThen(folders.ensureListed(project), nodeProjectCheckout(project))
                : folders.checkout(project),
            ),
          SearchFiles: sources.searchFiles,
          ListSkills: sources.listSkills,
          GetRemoteThreadStart: (request) =>
            Effect.flatMap(NodeSession, (node) =>
              node && request.remoteProject
                ? creation.remoteOrigin(request)
                : Effect.fail(new WorkspaceError({ reason: 'Unauthorized' })),
            ),
          CreateThread: createThread,
          CreateThreadInGroup: createThread,
          ArchiveThread: ({ id }) =>
            archive
              .archive(id)
              .pipe(Effect.map(archiveReceipt(id)), Effect.ensuring(rooms.refresh)),
          ArchiveCompletedThread: ({ id, completedRevision }) =>
            archive
              .archive(id, { completedRevision })
              .pipe(Effect.map(archiveReceipt(id)), Effect.ensuring(rooms.refresh)),
          UnarchiveThread: ({ id }) =>
            archive.unarchive(id).pipe(
              Effect.map(() => execution.changes.publishArchive(id)),
              Effect.ensuring(rooms.refresh),
            ),
          RenameThread: ({ id, title }) =>
            creation
              .ensureReady(id)
              .pipe(Effect.andThen(organization.rename(id, title)), Effect.tap(changed(id))),
          PinThread: ({ id, pinned }) => organization.pin(id, pinned).pipe(Effect.tap(changed(id))),
          MarkThreadUnread: ({ id }) => organization.markUnread(id).pipe(Effect.tap(changed(id))),
          GetThreadLocation: ({ id }) => organization.location(id),
          RevealThreadFolder: ({ id }) => organization.reveal(id),
          GetThreadDeletion: ({ id }) => deletion.impact(id),
          DeleteThread: ({ id, confirmed }) =>
            deletion
              .remove(id, confirmed)
              .pipe(Effect.tap(changed(id)), Effect.ensuring(rooms.refresh)),
        }
      }),
    ).pipe(Layer.provide(RateLimiter.layerStoreMemory)),
    WorkspaceLiveRpc.toLayer(
      Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const execution = yield* ThreadExecution
        const rooms = yield* Rooms
        const workspace = yield* makeWorkspaceFeed(reader, execution.changes, rooms)
        const watches = yield* makeThreadWatchReads(reader)
        const bases = makeTimelineBases()
        const creation = yield* ThreadCreation
        const accounts = yield* ProviderAccounts
        const github = yield* GitHubConnection
        const gitHubCli = yield* GitHubCliUpdates
        const repositories = yield* GitHubRepositories
        const projects = yield* ProjectCreation
        const pullRequests = yield* PullRequests

        return {
          ProveEnvironment: ({ challenge }) =>
            Effect.gen(function* () {
              const proof = yield* prove?.(challenge) ?? Effect.succeed(undefined)

              return proof ?? (yield* new WorkspaceError({ reason: 'Unauthorized' }))
            }),
          WatchWorkspace: (_, { headers }) => {
            const feed = showsSideChats(headers) ? workspace : workspace.withoutSideChats

            return headers[workspaceSyncHeader] === '1'
              ? workspaceFrames(feed, reader.journal, headers[workspaceResumeHeader])
              : feed.watch
          },
          ...(reader.background ?? backgroundWatch(execution.background, execution.watches)),
          ...terminalWatches(execution.terminals),
          ...roomWatches(rooms),
          WatchPullRequests: () => pullRequests.legacyBadges,
          WatchPullRequestStatuses: () => pullRequests.badges,
          WatchFollowedPullRequests: () => pullRequests.followed,
          WatchThreadEnvironment: ({ id, watchDiff }) => pullRequests.watch(id, watchDiff),
          WatchThread: ({ id }, { headers }) => {
            const frames = watchThread(watches, execution, id, {
              metadata: headers[threadMetadataHeader] === '1',
              failureReads: headers[threadFailureReadHeader] === '1',
              patches: live && headers[threadPatchHeader] === '1' ? bases : undefined,
            })

            const older = olderClient(headers)
            const readable = older ? Stream.map(frames, older.frame) : frames

            return headers[threadPartsHeader] === '1' ? sendInParts(readable) : readable
          },
          FollowThread: (request, { headers }) => {
            const outputs = request.resume
              ? Stream.unwrap(
                  Effect.as(creation.ensureReady(request.id), execution.follow(request)),
                )
              : execution.follow(request)

            const older = olderClient(headers)

            return older ? Stream.filter(outputs, older.shows) : outputs
          },
          AddAccount: ({ provider }) => accounts.add(provider),
          ConnectGitHub: () => github.connect,
          GrantGitHubAccess: ({ login }) => github.grant(login),
          UpdateGitHubCli: () => Stream.fromEffect(gitHubCli.update),
          CloneRepository: live
            ? (request) =>
                Stream.unwrap(
                  Effect.map(NodeSession, (node) => repositories.clone(request, node)),
                ).pipe(Stream.ensuring(rooms.refresh))
            : () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          CreateProject: live
            ? (request) => projects.create(request).pipe(Stream.ensuring(rooms.refresh))
            : () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
        }
      }),
    ),
  )
