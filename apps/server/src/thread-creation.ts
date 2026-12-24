import { homedir } from 'node:os'

import { ModelProvider } from '@harness/agent-loop/model-provider'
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
import { fetchBranchAhead, placeOnBranch } from './existing-branch.ts'
import {
  branchExists,
  cleanCheckout,
  localBranches,
  provisionalBranch,
  readCheckout,
  switchBranch,
} from './git-checkout.ts'
import { listedProject } from './project-folders.ts'
import { fetchBase } from './remote-base.ts'
import { skillCatalog } from './skill-catalog.ts'
import { skillMentionsBeforeCheckout } from './skills.ts'
import { ThreadExecution } from './thread-execution.ts'
import { automaticBranchName } from './thread-naming.ts'
import type { ProjectNameSuggestion } from './thread-naming.ts'
import { recoverPlacedThread } from './thread-recovery.ts'
import { threadStartup } from './thread-startup.ts'
import { allocateWorktree } from './worktree-allocation.ts'
import { WorktreeReclaim, worktreeRoot } from './worktree-reclaim.ts'

export class ThreadCreation extends Context.Service<
  ThreadCreation,
  Effect.Success<ReturnType<typeof threadStartup>>
>()('@harness/server/ThreadCreation') {
  static readonly readOnly = Layer.succeed(ThreadCreation, {
    create: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    ensureReady: () => Effect.void,
  })
}

type CreatedThread = {
  readonly id: ThreadId
  readonly mentions?: ReadonlyArray<Mention>
  readonly startNaming?: Effect.Effect<void>
}

const rejected = (reason: WorkspaceError['reason']) => () => new WorkspaceError({ reason })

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
  suggest?: ProjectNameSuggestion,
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

      const checkout = (
        { project, checkout: choice, inputId }: CreateThread,
        fetched: Option.Option<string>,
        baseCommit: Option.Option<string>,
      ) =>
        Effect.gen(function* () {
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
            if (!branches.includes(choice.base)) {
              return yield* new WorkspaceError({ reason: 'InvalidSettings' })
            }

            const created = yield* allocateWorktree({
              ...choice,
              commit: Option.getOrUndefined(baseCommit),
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

            yield* switchBranch(project, choice.branch).pipe(
              Effect.uninterruptible,
              Effect.mapError(rejected('Unavailable')),
            )
          }

          return { cwd: project, automaticBranch: undefined }
        })

      const make = (request: CreateThread, startId?: ThreadId, recovering = false) =>
        Effect.gen(function* () {
          yield* listedProject(catalog, request.project)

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
            !(yield* branchExists(request.project, request.checkout.base))
          ) {
            return yield* new WorkspaceError({ reason: 'InvalidSettings' })
          }

          const fetched = yield* fetchBranchAhead(request.project, request.checkout)
          const baseCommit = yield* fetchBase(request.project, request.checkout)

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

            const { cwd, automaticBranch } = yield* checkout(request, fetched, baseCommit)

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
                cwd,
                systemPrompt,
                automaticBranch,
                ...chosen,
                origin: request.inputId,
                project: cwd === request.project ? undefined : request.project,
              })
              .pipe(Effect.mapError(rejected('Unavailable')))

            if (!nameBranch || !automaticBranch || !request.text.trim()) {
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
            Effect.scoped(placed).pipe(Effect.tap(({ cwd }) => execution.checkout.use(cwd))),
          )
        }).pipe(Effect.provideService(FileSystem.FileSystem, fs))

      const submitFirst = (request: CreateThread, startId?: ThreadId, recovering = false) =>
        Effect.gen(function* () {
          const saved = yield* catalog
            .createdBy(request.inputId)
            .pipe(Effect.mapError(rejected('Unavailable')))

          if (startId !== undefined && Option.isSome(saved)) {
            if (saved.value !== startId) {
              return yield* new WorkspaceError({ reason: 'InvalidInput' })
            }

            const recovered = yield* recoverPlacedThread(
              startId,
              request,
              catalog,
              execution,
              reclaim,
            )

            if (recovered === 'Accepted') {
              return startId
            }
          }

          const created: CreatedThread = Option.isSome(saved)
            ? { id: saved.value }
            : yield* make(request, startId, recovering)

          const { id, mentions } = created

          const input = {
            id,
            inputId: request.inputId,
            text: request.text,
            attachmentIds: request.attachmentIds ?? [],
            ...(request.mentions !== undefined && { mentions: request.mentions }),
          }

          const submit = execution.submit(input, mentions)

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
        }).pipe(Effect.scoped)

      return yield* threadStartup(catalog, execution.changes, submitFirst)
    }),
  )
}
