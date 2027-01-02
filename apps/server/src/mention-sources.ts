import type {
  ListSkills,
  MentionScope,
  SearchFiles,
  SkillSummary,
} from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { makeFileSearch, rankedPathList } from '@harness/tools/files'
import { Context, Effect, FileSystem, Layer, Option, Semaphore } from 'effect'

import { branchRemote } from './branch-remote.ts'
import { branchLocation } from './existing-branch.ts'
import { branchFiles, branchNamespace, refExists } from './git-checkout.ts'
import type { BranchNamespace } from './git-checkout.ts'
import { catalogThread, listedProject } from './project-folders.ts'
import { committedBase } from './remote-base.ts'
import { listSkills, personalSkills, skillsFrom } from './skills.ts'
import { existingWorktree } from './thread-creation.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const fileSearchLimit = 50

const fileSearchConcurrency = 2

export class MentionSources extends Context.Service<
  MentionSources,
  {
    readonly searchFiles: (
      request: SearchFiles,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspaceError>
    readonly listSkills: (
      request: ListSkills,
    ) => Effect.Effect<ReadonlyArray<SkillSummary>, WorkspaceError>
    readonly projectFolder: (
      scope: typeof MentionScope.Type,
    ) => Effect.Effect<string, WorkspaceError>
  }
>()('@harness/server/MentionSources') {
  static readonly unavailable = Layer.succeed(MentionSources, {
    searchFiles: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
    listSkills: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
    projectFolder: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
  })
}

type BranchChoice = Extract<Checkout, { readonly _tag: 'BranchWorktree' }>

const inBranch = (
  project: string,
  branch: string,
  query: string,
  namespace: BranchNamespace = 'refs/heads',
) =>
  Effect.gen(function* () {
    if (!(yield* refExists(project, `${namespace}/${branch}`))) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const files = yield* branchFiles(project, branch, namespace).pipe(Effect.mapError(unavailable))

    return yield* rankedPathList(files, query, fileSearchLimit)
  })

const previewNamespace = (project: string, { branch, repository }: BranchChoice) =>
  branchRemote(project, repository).pipe(
    Effect.mapError(unavailable),
    Effect.flatMap((remote) => branchNamespace(project, branch, remote)),
  )

export const mentionSourcesLayer = (home: string) =>
  Layer.effect(
    MentionSources,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const reclaim = yield* WorktreeReclaim
      const search = yield* makeFileSearch

      const searches = yield* Semaphore.make(fileSearchConcurrency)

      const inDirectory = (directory: string, query: string) =>
        search(directory, query, fileSearchLimit).pipe(Effect.mapError(unavailable))

      const inWorktree = (project: string, path: string, query: string) =>
        reclaim.exclusive(
          existingWorktree(catalog, reclaim, project, path).pipe(
            Effect.flatMap((directory) => inDirectory(directory, query)),
          ),
        )

      const located = (project: string, branch: string) =>
        branchLocation({ project, branch, catalog, reclaim }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.mapError(unavailable),
        )

      const inExistingBranch = (project: string, choice: BranchChoice, query: string) =>
        Effect.gen(function* () {
          const { branch } = choice
          const location = yield* located(project, branch)

          if (location._tag === 'Checkout') {
            return location.path === project
              ? yield* inDirectory(project, query)
              : yield* inWorktree(project, location.path, query)
          }

          const namespace = yield* previewNamespace(project, choice)

          if (Option.isNone(namespace)) {
            return []
          }

          const files = yield* branchFiles(project, branch, namespace.value).pipe(
            Effect.mapError(unavailable),
          )

          return yield* rankedPathList(files, query, fileSearchLimit)
        })

      const existingBranchSkills = (project: string, choice: BranchChoice) =>
        Effect.gen(function* () {
          const { branch } = choice
          const location = yield* located(project, branch)

          if (location._tag === 'Checkout') {
            return yield* listSkills(fs, location.path, home)
          }

          const namespace = yield* previewNamespace(project, choice)

          return yield* Option.match(namespace, {
            onNone: () => personalSkills(fs, home),
            onSome: (refs) => skillsFrom(fs, project, home, Option.some(`${refs}/${branch}`)),
          })
        })

      const selected = ({ scope, query }: SearchFiles) =>
        Effect.gen(function* () {
          if (scope._tag === 'Thread') {
            const { cwd, project } = yield* catalogThread(catalog, scope.id)

            return project === null || project === cwd
              ? yield* inDirectory(cwd, query)
              : yield* inWorktree(project, cwd, query)
          }

          const { project, checkout } = scope

          yield* listedProject(catalog, project)

          switch (checkout._tag) {
            case 'Current':
              return yield* inDirectory(project, query)
            case 'Worktree':
              return yield* inWorktree(project, checkout.path, query)
            case 'Branch':
              return yield* inBranch(project, checkout.branch, query)
            case 'NewWorktree': {
              const { namespace, branch } = yield* committedBase(project, checkout)

              return yield* inBranch(project, branch, query, namespace)
            }
            case 'BranchWorktree':
              return yield* inExistingBranch(project, checkout, query)
          }
        })

      const skillDirectory = (scope: ListSkills['scope']) =>
        Effect.gen(function* () {
          if (scope._tag === 'Thread') {
            return (yield* catalogThread(catalog, scope.id)).cwd
          }

          yield* listedProject(catalog, scope.project)

          return scope.checkout._tag === 'Worktree'
            ? yield* existingWorktree(catalog, reclaim, scope.project, scope.checkout.path)
            : scope.project
        })

      const scopedSkills = (scope: ListSkills['scope']) =>
        Effect.gen(function* () {
          const directory = yield* skillDirectory(scope)

          if (scope._tag === 'NewChat' && scope.checkout._tag === 'BranchWorktree') {
            return yield* existingBranchSkills(directory, scope.checkout)
          }

          return yield* listSkills(
            fs,
            directory,
            home,
            scope._tag === 'NewChat' ? scope.checkout : undefined,
          )
        })

      return MentionSources.of({
        searchFiles: (request) => searches.withPermits(1)(selected(request)),
        projectFolder: (scope) =>
          scope._tag === 'Thread'
            ? Effect.map(catalogThread(catalog, scope.id), ({ cwd, project }) => project ?? cwd)
            : Effect.as(listedProject(catalog, scope.project), scope.project),
        listSkills: ({ scope }) =>
          scopedSkills(scope).pipe(
            Effect.map((skills) =>
              skills.map(({ name, description, source }) => ({ name, description, source })),
            ),
          ),
      })
    }),
  )
