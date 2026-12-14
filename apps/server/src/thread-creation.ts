import { homedir } from 'node:os'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { personalInstructions, projectPrompt } from '@harness/thread-runtime/project-prompt'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { resolveModelSettings, resolveThreadAccount } from '@harness/thread-runtime/thread-settings'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option } from 'effect'

import {
  branchExists,
  cleanCheckout,
  localBranches,
  provisionalBranch,
  readCheckout,
  switchBranch,
} from './git-checkout.ts'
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

export const listedProject = (catalog: ThreadCatalog['Service'], project: string) =>
  Effect.gen(function* () {
    const projects = yield* catalog.projects.pipe(Effect.mapError(rejected('Unavailable')))

    if (!projects.includes(project)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }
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

      const nameBranch = suggest && automaticBranchName(catalog, reclaim, execution, fs, suggest)

      const pending = new Map<InputId, Deferred.Deferred<CreatedThread, WorkspaceError>>()

      const checkout = ({ project, checkout: choice, inputId }: CreateThread) =>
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

          const branches = yield* localBranches(project).pipe(
            Effect.mapError(rejected('InvalidSettings')),
          )

          if (choice._tag === 'NewWorktree') {
            if (!branches.includes(choice.base)) {
              return yield* new WorkspaceError({ reason: 'InvalidSettings' })
            }

            const created = yield* allocateWorktree({
              ...choice,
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

      const make = (request: CreateThread, startId?: ThreadId) =>
        Effect.gen(function* () {
          yield* listedProject(catalog, request.project)

          const chosen = yield* Effect.gen(function* () {
            const selection = yield* resolveModelSettings(request).pipe(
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

            return { ...selection, ...(account !== null && { account }) }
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
            )

            const { cwd, automaticBranch } = yield* checkout(request)

            const mentions = yield* located(cwd)

            const instructions = yield* projectPrompt(cwd, personal).pipe(
              unreadable,
              Effect.mapError(rejected('InvalidSettings')),
            )

            const skills = yield* skillCatalog(fs, cwd, home)

            const branchPolicy =
              automaticBranch !== undefined
                ? automaticBranchPolicy
                : cwd !== request.project
                  ? 'Reuse this worktree and its selected branch. Do not rename, create or switch branches unless explicitly asked.'
                  : ''

            const systemPrompt = [instructions, branchPolicy, skills].filter(Boolean).join('\n\n')

            const created = yield* catalog
              .create({
                startId,
                cwd,
                systemPrompt,
                automaticBranch,
                ...chosen,
                origin: request.inputId,
                project: cwd === request.project ? undefined : request.project,
              })
              .pipe(Effect.option)

            if (Option.isNone(created)) {
              const id = yield* catalog
                .createdBy(request.inputId)
                .pipe(Effect.flatMap(Effect.fromOption), Effect.mapError(rejected('Unavailable')))

              return { id, mentions, cwd }
            }

            const id = created.value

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

          return yield* reclaim.exclusive(
            Effect.scoped(placed).pipe(Effect.tap(({ cwd }) => execution.checkout.use(cwd))),
          )
        }).pipe(Effect.provideService(FileSystem.FileSystem, fs))

      const placement = (request: CreateThread) =>
        Effect.suspend(() => {
          const current = pending.get(request.inputId)

          if (current) {
            return Deferred.await(current)
          }

          return Effect.gen(function* () {
            const done = yield* Deferred.make<CreatedThread, WorkspaceError>()

            pending.set(request.inputId, done)

            return yield* make(request).pipe(
              Effect.onExit((exit) =>
                Effect.andThen(
                  Deferred.done(done, exit),
                  Effect.sync(() => pending.delete(request.inputId)),
                ),
              ),
            )
          })
        })

      const submitFirst = (request: CreateThread, startId?: ThreadId) =>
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
            : yield* startId === undefined ? placement(request) : make(request, startId)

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
