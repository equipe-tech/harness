import type { ThreadId } from '@harness/contracts/ids'
import type { ProviderName, ProviderUsage } from '@harness/contracts/provider-account'
import { workspaceRecoverySpan } from '@harness/contracts/server-trace'
import {
  threadFailureReadHeader,
  threadMetadataHeader,
  threadPatchHeader,
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  workspaceSyncHeader,
} from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { workspaceResumeHeader } from '@harness/contracts/workspace-sync'
import { Effect, Layer, Stream } from 'effect'
import { RateLimiter } from 'effect/persistence'

import {
  backgroundWatch,
  deleteBackgroundCommand,
  stopBackgroundCommands,
} from './background-watch.ts'
import { CoordinationStore } from './coordination-settings.ts'
import { GitHubConnection, listForGitHubLogin } from './github-connection.ts'
import { GitHubPreviews } from './github-previews.ts'
import { GitHubRepositories } from './github-repositories.ts'
import {
  acceptsThreadRequests,
  legacyDetail,
  legacyFrame,
  legacyOutput,
} from './legacy-thread-requests.ts'
import { MentionSources } from './mention-sources.ts'
import { ProjectCreation } from './project-creation.ts'
import { ProjectFolders } from './project-folders.ts'
import { ProjectNamingStore } from './project-naming-settings.ts'
import { ProviderAccounts } from './provider-accounts.ts'
import { PullRequests } from './pull-requests.ts'
import { ServerStatusReader } from './server-status.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadDeletion } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadLifecycleStore } from './thread-lifecycle.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { makeThreadWatchReads, watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'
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

export const workspaceHandlers = (live: boolean, port: number) =>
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
        const naming = yield* ProjectNamingStore
        const memory = yield* WorkspaceMemory
        const lifecycle = yield* ThreadLifecycleStore
        const coordination = yield* CoordinationStore
        const maintenance = yield* WorkspaceMaintenance
        const creation = yield* ThreadCreation
        const archive = yield* ThreadArchive
        const deletion = yield* ThreadDeletion
        const organization = yield* ThreadOrganization
        const accounts = yield* ProviderAccounts
        const github = yield* GitHubConnection
        const repositories = yield* GitHubRepositories
        const previews = yield* GitHubPreviews
        const sources = yield* MentionSources
        const pullRequests = yield* PullRequests

        const changed = (id: ThreadId, change: 'Interactive' | 'Read' = 'Interactive') =>
          Effect.sync(() => execution.changes.publish(id, change))

        const createThread = (request: CreateThread) =>
          creation.create(request).pipe(
            Effect.tap((id) => folders.restoreThreadProject(id)),
            Effect.tap(changed),
          )

        const published = () => Effect.sync(() => execution.changes.publishWorkspace())

        return {
          GetMemory: ({ project }) => memory.read(project),
          ChangeThreadLifecycle: lifecycle.change,
          GetCompletionPolicy: ({ project }) => lifecycle.get(project),
          SetCompletionPolicy: lifecycle.set,
          PreviewCompletion: lifecycle.preview,
          GetCoordination: ({ project }) => coordination.get(project),
          SetCoordination: (request) => coordination.set(request).pipe(Effect.tap(published)),
          GroupThreads: (request) => coordination.group(request).pipe(Effect.tap(published)),
          GetCheckout: ({ id }) => maintenance.inspect(id),
          RepairCheckout: maintenance.repair,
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
          GetThread: (request, { headers }) =>
            acceptsThreadRequests(headers)
              ? reader.GetThread(request)
              : Effect.map(reader.GetThread(request), legacyDetail),
          GetThreadSession: reader.GetThreadSession,
          GetThreadOptions: ({ includeAccounts, cwd }) =>
            folders.threadOptions(includeAccounts, cwd),
          GetThreadAlertPreviews: reader.GetThreadAlertPreviews,
          DeleteBackgroundCommand: (request) =>
            deleteBackgroundCommand(live ? execution.background : undefined, request),
          StopBackgroundCommands: ({ id, commandIds }) =>
            stopBackgroundCommands(live ? execution.background : undefined, id, commandIds),
          MarkThreadRead: live
            ? (request) =>
                reader.MarkThreadRead(request).pipe(Effect.tap(changed(request.id, 'Read')))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          UpdateThreadSettings: (request) =>
            execution.updateSettings(request).pipe(Effect.tap(changed(request.id))),
          UploadAttachment: execution.uploadAttachment,
          GetThreadAttachment: reader.GetThreadAttachment,
          GetMessageFile: ({ id, path }) => organization.getMessageFile(id, path),
          RevealMessageFile: ({ id, path }) => organization.revealMessageFile(id, path),
          SubmitThreadInput: (request) =>
            Effect.gen(function* () {
              yield* creation.ensureReady(request.id)

              const { inputId, started } = yield* execution.submitReply(
                request,
                archive.reopen(request.id),
              )

              if (started) {
                yield* folders.restoreThreadProject(request.id)

                yield* changed(request.id)
              }

              return inputId
            }),
          CancelThreadRun: ({ id, runId }) =>
            execution.cancel(id, runId).pipe(Effect.tap(changed(id))),
          SetQuotaResume: execution.setQuotaResume,
          ContinueWithModel: (request) =>
            execution.continueWithModel(request).pipe(Effect.tap(changed(request.id))),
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
          MakeDefaultAccount: accounts.makeDefault,
          SignOutAccount: accounts.signOut,
          GetGitHubStatus: () => github.status,
          ListGitHubRepositories: (request) =>
            listForGitHubLogin(github.status, (login) =>
              repositories.list(request?.page === undefined ? login : request),
            )(request),
          CheckGitHubProjectOrigin: repositories.checkOrigin,
          ListGitHubOrganizations: listForGitHubLogin(github.status, repositories.organizations),
          GetThreadGitHubRemote: ({ id }) => previews.remote(id),
          GetGitHubItems: ({ items }) => previews.items(items),
          GetGitHubPreview: previews.preview,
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
            ? ({ path }) => folders.add(path).pipe(Effect.tap(published))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          ListProjects: () => folders.list,
          RenameProject: live
            ? ({ path, name }) => folders.rename(path, name).pipe(Effect.tap(published))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          RemoveProject: live
            ? ({ path }) => folders.remove(path).pipe(Effect.tap(published))
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          GetProjectDefaults: () => folders.defaults,
          GetProjectNamingSettings: ({ project }) =>
            folders.ensureListed(project).pipe(Effect.andThen(naming.get(project))),
          SetProjectNamingSettings: () =>
            Effect.fail(new WorkspaceError({ reason: live ? 'InvalidSettings' : 'ReadOnly' })),
          UpdateProjectNamingSetting: live
            ? ({ project, change }) =>
                Effect.gen(function* () {
                  yield* folders.ensureListed(project)

                  const models =
                    change.field === 'namingModel' && change.value !== null
                      ? (yield* folders.threadOptions(false)).models
                      : []

                  return yield* naming.update(project, change, models)
                })
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          SetDefaultFolder: live
            ? ({ path }) => folders.setDefaultFolder(path)
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          GetProjectCheckout: ({ project }) => folders.checkout(project),
          SearchFiles: sources.searchFiles,
          ListSkills: sources.listSkills,
          CreateThread: createThread,
          CreateThreadInGroup: createThread,
          ArchiveThread: ({ id, withRevision }) =>
            archive.archive(id).pipe(
              Effect.map((worktree) => {
                const revision = execution.changes.publishArchive(id)

                return withRevision ? { revision, worktree } : worktree
              }),
            ),
          ArchiveCompletedThread: ({ id, completedRevision }) =>
            archive.archive(id, { completedRevision }).pipe(
              Effect.map((worktree) => ({
                revision: execution.changes.publishArchive(id),
                worktree,
              })),
            ),
          UnarchiveThread: ({ id, withRevision }) =>
            archive.unarchive(id).pipe(
              Effect.map(() => {
                const revision = execution.changes.publishArchive(id)

                return withRevision ? revision : undefined
              }),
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
            deletion.remove(id, confirmed).pipe(Effect.tap(changed(id))),
        }
      }),
    ).pipe(Layer.provide(RateLimiter.layerStoreMemory)),
    WorkspaceLiveRpc.toLayer(
      Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const execution = yield* ThreadExecution
        const workspace = yield* makeWorkspaceFeed(reader, execution.changes)
        const watches = yield* makeThreadWatchReads(reader)
        const bases = makeTimelineBases()
        const creation = yield* ThreadCreation
        const accounts = yield* ProviderAccounts
        const github = yield* GitHubConnection
        const repositories = yield* GitHubRepositories
        const projects = yield* ProjectCreation
        const pullRequests = yield* PullRequests

        return {
          WatchWorkspace: (_, { headers }) =>
            headers[workspaceSyncHeader] === '1'
              ? workspaceFrames(workspace, reader.journal, headers[workspaceResumeHeader])
              : workspace.watch,
          ...(reader.background ?? backgroundWatch(execution.background)),
          WatchPullRequests: () => pullRequests.badges,
          WatchThreadEnvironment: ({ id }) => pullRequests.watch(id),
          WatchThread: ({ id }, { headers }) => {
            const frames = watchThread(watches, execution, id, {
              metadata: headers[threadMetadataHeader] === '1',
              failureReads: headers[threadFailureReadHeader] === '1',
              patches: live && headers[threadPatchHeader] === '1' ? bases : undefined,
            })

            return acceptsThreadRequests(headers) ? frames : Stream.map(frames, legacyFrame)
          },
          FollowThread: (request, { headers }) => {
            const outputs = request.resume
              ? Stream.unwrap(
                  Effect.as(creation.ensureReady(request.id), execution.follow(request)),
                )
              : execution.follow(request)

            return acceptsThreadRequests(headers) ? outputs : Stream.filter(outputs, legacyOutput)
          },
          AddAccount: ({ provider }) => accounts.add(provider),
          ConnectGitHub: () => github.connect,
          CloneRepository: live
            ? repositories.clone
            : () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          CreateProject: live
            ? projects.create
            : () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
        }
      }),
    ),
  )
