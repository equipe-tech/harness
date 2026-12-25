import { homedir } from 'node:os'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { makeProjectPrompt, personalInstructions } from '@harness/thread-runtime/project-prompt'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import {
  resolveModelSettings,
  resolveStoredModelSettings,
  resolveThreadAccount,
} from '@harness/thread-runtime/thread-settings'
import { Context, Effect, Fiber, FileSystem, Layer, Option } from 'effect'

import { agentCatalog } from './agent-catalog.ts'
import { checkAgentStart, refusedStart } from './agent-start.ts'
import { fetchBranchAhead, placeOnBranch } from './existing-branch.ts'
import {
  cleanCheckout,
  localBranches,
  provisionalBranch,
  readCheckout,
  switchBranch,
} from './git-checkout.ts'
import { listedProject } from './project-folders.ts'
import { baseExists, fetchBase } from './remote-base.ts'
import { skillCatalog } from './skill-catalog.ts'
import { skillMentionsBeforeCheckout } from './skills.ts'
import { ThreadExecution } from './thread-execution.ts'
import { automaticBranchName } from './thread-naming.ts'
import type { NameSuggestion } from './thread-naming.ts'
import { recoverThreadCheckout, releasePlacementLocks } from './thread-recovery.ts'
import { placementError, threadStartup } from './thread-startup.ts'
import type { AgentBase } from './thread-startup.ts'
import { allocateWorktree, unlockPlacedWorktree } from './worktree-allocation.ts'
import { WorktreeReclaim, worktreeRoot } from './worktree-reclaim.ts'

export class ThreadCreation extends Context.Service<
  ThreadCreation,
  {
    readonly create: (request: CreateThread) => Effect.Effect<ThreadId, WorkspaceError>
    readonly checkAgent: (request: CreateThread) => Effect.Effect<CreateThread, ToolFailure>
    readonly fetchAgentBase: (target: ThreadId, request: CreateThread) => AgentBase
    readonly placeAgent: (
      target: ThreadId,
      request: CreateThread,
      title: string,
      source: ThreadId,
      base?: AgentBase,
    ) => Effect.Effect<void, WorkspaceError>
    readonly ensureReady: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/ThreadCreation') {
  static readonly readOnly = Layer.succeed(ThreadCreation, {
    create: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    checkAgent: () => Effect.fail(refusedStart('This workspace is read-only.')),
    fetchAgentBase: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    placeAgent: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    ensureReady: () => Effect.void,
  })
}

type CreatedThread = {
  readonly id: ThreadId
  readonly mentions?: ReadonlyArray<Mention>
  readonly startNaming?: Effect.Effect<void>
}

const rejected = (reason: WorkspaceError['reason']) => () => new WorkspaceError({ reason })

const missingBase = (agent: boolean) =>
  new WorkspaceError({ reason: agent ? 'BranchMissing' : 'InvalidSettings' })

const firstInput = (id: ThreadId, request: CreateThread) => ({
  id,
  inputId: request.inputId,
  text: request.text,
  attachmentIds: request.attachmentIds ?? [],
  ...(request.mentions !== undefined && { mentions: request.mentions }),
})

export const existingWorktree = (
  catalog: ThreadCatalog['Service'],
  reclaim: WorktreeReclaim['Service'],
  project: string,
  path: string,
) =>
  Effect.gen(function* () {
    const known = yield* catalog.worktrees(project).pipe(Effect.mapError(rejected('Unavailable')))

    if (!known.includes(path) || !(yield* reclaim.linked(project, path))) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    return path
  })

const automaticBranchPolicy = [
  'Harness created the branch for this worktree. Reuse it. Do not create or switch branches unless explicitly asked.',
  'Once the task is clear, the coordinator must check the current name before committing. If it is provisional (harness/<hash>) or inaccurate, use await tools.rename_branch({name: "fix/login-form"}) in exec with a suitable English type/short-description.',
  'Workers must not rename branches. If the tool refuses, keep the current branch. Do not bypass the tool with Git.',
].join(' ')

export const threadCreationLayer = <E>(
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  worktrees: (project: string) => string = worktreeRoot,
  home = homedir(),
  suggest?: NameSuggestion,
) => {
  return Layer.effect(
    ThreadCreation,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution
      const reclaim = yield* WorktreeReclaim
      const projectPrompt = yield* makeProjectPrompt

      const nameBranch = suggest && automaticBranchName(catalog, reclaim, execution, fs, suggest)

      const checkGroup = (request: CreateThread) =>
        catalog.starts.checkGroup(request).pipe(Effect.mapError(placementError))

      const checkout = (
        request: CreateThread,
        fetched: Option.Option<string>,
        baseCommit: Option.Option<string>,
        allocation: string | undefined,
      ) =>
        Effect.gen(function* () {
          const { project, checkout: choice, inputId } = request

          if (choice._tag === 'Current') {
            return { cwd: project, automaticBranch: undefined }
          }

          if (choice._tag === 'Worktree') {
            return {
              cwd: yield* existingWorktree(catalog, reclaim, project, choice.path),
              automaticBranch: undefined,
            }
          }

          if (choice._tag === 'BranchWorktree') {
            const cwd = yield* placeOnBranch({
              project,
              branch: choice.branch,
              repository: choice.repository,
              root: worktrees(project),
              catalog,
              reclaim,
              fetched,
              inputId,
            })

            return { cwd, automaticBranch: undefined }
          }

          const branches = yield* localBranches(project).pipe(
            Effect.mapError(rejected('InvalidSettings')),
          )

          if (choice._tag === 'NewWorktree') {
            if (Option.isNone(baseCommit) && !branches.includes(choice.base)) {
              return yield* missingBase(allocation !== undefined)
            }

            const created = yield* allocateWorktree({
              ...choice,
              commit: Option.getOrUndefined(baseCommit),
              allocation,
              automaticName: provisionalBranch(inputId),
              project,
              root: worktrees(project),
              branches,
              reserved: reclaim.reserved,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new WorkspaceError({
                    reason:
                      error._tag === 'BranchNameConflict' ? 'BranchNameConflict' : 'Unavailable',
                  }),
              ),
            )

            return { cwd: created.path, automaticBranch: created.automaticBranch }
          }

          if (!branches.includes(choice.branch)) {
            return yield* new WorkspaceError({ reason: 'InvalidSettings' })
          }

          const { branch } = yield* readCheckout(project)

          if (branch !== choice.branch) {
            yield* execution.checkout.reserveSwitch(project, catalog)

            const clean = yield* cleanCheckout(project).pipe(
              Effect.mapError(rejected('Unavailable')),
            )

            if (!clean) {
              return yield* new WorkspaceError({ reason: 'UncommittedChanges' })
            }

            yield* checkGroup(request)

            yield* switchBranch(project, choice.branch).pipe(
              Effect.uninterruptible,
              Effect.mapError(rejected('Unavailable')),
            )
          }

          return { cwd: project, automaticBranch: undefined }
        })

      const make = (
        request: CreateThread,
        startId?: ThreadId,
        recovering = false,
        agent?: {
          readonly source: ThreadId
          readonly title: string
          readonly allocation: string
          readonly base: AgentBase | undefined
        },
      ) =>
        Effect.gen(function* () {
          yield* listedProject(catalog, request.project)

          if (startId === undefined || recovering) {
            yield* checkGroup(request)
          }

          const { models, ...chosen } = yield* Effect.gen(function* () {
            const resolveSettings = recovering ? resolveStoredModelSettings : resolveModelSettings

            const selection = yield* resolveSettings(request).pipe(
              Effect.mapError(rejected('InvalidSettings')),
            )

            const { models } = yield* ModelProvider

            yield* execution.validateSubmission(
              {
                text: request.text,
                attachmentIds: request.attachmentIds ?? [],
                mentions: request.mentions ?? [],
              },
              models.some((model) => model.id === selection.model && model.imageInput),
            )

            const account = yield* resolveThreadAccount(
              selection.model,
              request.account ?? null,
            ).pipe(Effect.mapError(rejected('InvalidAccount')))

            return { ...selection, models, ...(account !== null && { account }) }
          }).pipe(
            Effect.provide(providers(request.project)),
            Effect.mapError((error) =>
              error instanceof WorkspaceError
                ? error
                : new WorkspaceError({ reason: 'InvalidSettings' }),
            ),
          )

          const unreadable = Effect.tapError((error: unknown) =>
            Effect.logWarning('Could not read instructions for a new thread.', { error }),
          )

          if (
            request.checkout._tag === 'NewWorktree' &&
            !(yield* baseExists(request.project, request.checkout))
          ) {
            return yield* missingBase(agent !== undefined)
          }

          const fetched = yield* fetchBranchAhead(request.project, request.checkout)
          const baseCommit = yield* agent?.base ?? fetchBase(request.project, request.checkout)

          const placed = Effect.gen(function* () {
            const personal = yield* personalInstructions(home).pipe(
              unreadable,
              Effect.mapError(rejected('InvalidSettings')),
            )

            const located = yield* skillMentionsBeforeCheckout(
              fs,
              request.project,
              request.checkout,
              home,
              request.mentions ?? [],
              baseCommit,
            )

            yield* checkGroup(request)

            const { cwd, automaticBranch } = yield* checkout(
              request,
              fetched,
              baseCommit,
              agent?.allocation,
            )

            const { mentions, available } = yield* located(cwd)

            const { instructions, skills, agents } = yield* Effect.all(
              {
                instructions: projectPrompt(cwd, personal).pipe(
                  unreadable,
                  Effect.mapError(rejected('InvalidSettings')),
                ),
                skills: skillCatalog(available, cwd, home),
                agents: agentCatalog(fs, cwd, home, models, chosen),
              },
              { concurrency: 3 },
            )

            const branchPolicy =
              automaticBranch !== undefined
                ? automaticBranchPolicy
                : cwd !== request.project
                  ? 'Reuse this worktree and its selected branch. Do not rename, create or switch branches unless explicitly asked.'
                  : ''

            const systemPrompt = [instructions, branchPolicy, skills, agents]
              .filter(Boolean)
              .join('\n\n')

            const id = yield* catalog
              .create({
                startId,
                agent,
                cwd,
                systemPrompt,
                automaticBranch,
                ...chosen,
                origin: request.inputId,
                group: request.group,
                project: cwd === request.project ? undefined : request.project,
              })
              .pipe(Effect.mapError(placementError))

            if (agent || !nameBranch || !automaticBranch || !request.text.trim()) {
              return { id, mentions, cwd }
            }

            const provisional = {
              ...automaticBranch,
              owner: id,
              path: cwd,
              project: request.project,
            }

            const startNaming = yield* nameBranch(provisional, request).pipe(
              Effect.forkIn(scope),
              Effect.asVoid,
              Effect.cached,
            )

            return { id, mentions, cwd, startNaming }
          })

          const reserve =
            request.checkout._tag === 'Current' || request.checkout._tag === 'Worktree'
              ? reclaim.shared
              : reclaim.exclusive

          return yield* reserve(
            Effect.scoped(placed).pipe(
              Effect.tap(({ cwd }) =>
                agent && request.checkout._tag === 'NewWorktree'
                  ? unlockPlacedWorktree(request.project, cwd, agent.allocation).pipe(
                      Effect.mapError(rejected('Unavailable')),
                    )
                  : Effect.void,
              ),
              Effect.tap(({ cwd }) => execution.checkout.use(cwd)),
            ),
          )
        }).pipe(Effect.provideService(FileSystem.FileSystem, fs))

      const recoverFirstInput = Effect.fnUntraced(function* (
        request: CreateThread,
        id: ThreadId,
        startId?: ThreadId,
      ) {
        if (startId === undefined && request.group === undefined) {
          return 'Submit'
        }

        if (startId !== undefined && id !== startId) {
          return yield* new WorkspaceError({ reason: 'InvalidInput' })
        }

        if (yield* execution.acceptedInput(firstInput(id, request))) {
          return 'Accepted'
        }

        yield* recoverThreadCheckout(id, request, catalog, execution, reclaim)

        return 'Submit'
      })

      const submitFirst = (request: CreateThread, startId?: ThreadId, recovering = false) =>
        Effect.gen(function* () {
          const saved = yield* catalog.starts
            .clientOrigin(request)
            .pipe(Effect.mapError(rejected('Unavailable')))

          if (saved?._tag === 'Conflict') {
            return yield* new WorkspaceError({ reason: 'InvalidInput' })
          }

          if (saved && (yield* recoverFirstInput(request, saved.id, startId)) === 'Accepted') {
            return saved.id
          }

          const created: CreatedThread = saved ?? (yield* make(request, startId, recovering))

          const { id, mentions } = created
          const submit = execution.submit(firstInput(id, request), mentions)

          if (created.startNaming) {
            yield* submit.pipe(
              Effect.tap(created.startNaming),
              Effect.forkIn(scope, { startImmediately: true }),
              Effect.flatMap(Fiber.join),
            )
          } else {
            yield* submit
          }

          return id
        }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.scoped)

      yield* releasePlacementLocks(catalog, reclaim).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not read committed thread placements.', { error }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.forkIn(scope),
      )

      const startup = yield* threadStartup(
        catalog,
        execution.changes,
        submitFirst,
        (request, { source, target, title }, reserved, base) =>
          reserved._tag === 'Saved'
            ? recoverThreadCheckout(target, request, catalog, execution, reclaim, {
                source,
                allocation: reserved.allocation,
              }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.scoped)
            : make(request, target, reserved._tag === 'Recover', {
                source,
                title,
                allocation: reserved.allocation,
                base,
              }).pipe(Effect.scoped, Effect.asVoid),
      )

      return {
        ...startup,
        checkAgent: (request) =>
          Layer.build(providers(request.project)).pipe(
            Effect.mapError(() => refusedStart('The models of this project are not available.')),
            Effect.flatMap((models) =>
              checkAgentStart(request).pipe(Effect.provideContext(models)),
            ),
            Effect.scoped,
          ),
        fetchAgentBase: (target, { project, checkout }) =>
          catalog.find(target).pipe(
            Effect.mapError(rejected('Unavailable')),
            Effect.flatMap((placed) =>
              Option.isSome(placed) ? Effect.succeedNone : fetchBase(project, checkout),
            ),
          ),
      }
    }),
  )
}
