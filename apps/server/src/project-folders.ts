import { homedir, hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'

import type { ModelCapability, ProviderAccount } from '@harness/agent-loop/model-provider'
import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  ModelChoice,
  NewChat,
  ProjectCheckout,
  ProjectChoice,
  ProjectDefaults,
  ProjectFolder,
  ProjectSummary,
  ProjectTarget,
  ThreadOptions,
} from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { newThreadDefaults } from '@harness/thread-runtime/thread-settings'
import { Clock, Context, Effect, FileSystem, Iterable, Layer, Option } from 'effect'

import { gitHubCheckout, repositoryKey } from './checkout-refs.ts'
import { localBranches, readCheckout } from './git-checkout.ts'
import { expandPath, shownPath } from './home-paths.ts'
import { projectBases } from './remote-base.ts'
import { insideReservedFolder } from './reserved-folders.ts'
import { unavailable } from './workspace-unavailable.ts'

const folderLimit = 100

export class ProjectFolders extends Context.Service<
  ProjectFolders,
  {
    readonly newChat: Effect.Effect<Omit<NewChat, 'quotas'>, WorkspaceError>
    readonly threadOptions: (includeAccounts: boolean, cwd?: string) => Effect.Effect<ThreadOptions>
    readonly ensureListed: (path: string) => Effect.Effect<void, WorkspaceError>
    readonly browse: (path: string) => Effect.Effect<ReadonlyArray<ProjectFolder>, WorkspaceError>
    readonly add: (
      path: string,
      expectedOrigin?: GitHubRemote,
    ) => Effect.Effect<ProjectChoice, WorkspaceError>
    readonly list: Effect.Effect<ReadonlyArray<ProjectSummary>, WorkspaceError>
    readonly rename: (path: string, name: string) => Effect.Effect<ProjectChoice, WorkspaceError>
    readonly remove: (path: string) => Effect.Effect<void, WorkspaceError>
    readonly restoreThreadProject: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly defaults: Effect.Effect<ProjectDefaults, WorkspaceError>
    readonly setDefaultFolder: (path: string) => Effect.Effect<ProjectDefaults, WorkspaceError>
    readonly inspect: (path: string) => Effect.Effect<ProjectTarget, WorkspaceError>
    readonly checkout: (project: string) => Effect.Effect<ProjectCheckout, WorkspaceError>
  }
>()('@harness/server/ProjectFolders') {}

export const machineName = () => hostname().replace(/\.local$/u, '') || 'local'

export const projectChoice = (path: string, name: string | null = null): ProjectChoice => ({
  path,
  name: name ?? (basename(path) || path),
})

export const listedProject = (catalog: ThreadCatalog['Service'], project: string) =>
  Effect.gen(function* () {
    if (!(yield* catalog.hasProject(project).pipe(Effect.mapError(unavailable)))) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }
  })

export const catalogThread = (catalog: ThreadCatalog['Service'], id: ThreadId) =>
  catalog.find(id).pipe(
    Effect.mapError(unavailable),
    Effect.flatMap(Effect.fromOption),
    Effect.catchTag('NoSuchElementError', () =>
      Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
    ),
  )

const modelChoice = (model: ModelCapability): ModelChoice => ({
  id: model.id,
  name: model.name,
  provider: model.provider,
  thinkingLevels: model.thinkingLevels,
  speeds: model.speeds,
  imageInput: model.imageInput,
  contextWindow: model.contextWindow,
})

const browseTarget = (input: string, home: string) => {
  const expanded = expandPath(input, home)

  return input.endsWith('/') || input === '~'
    ? { directory: expanded, prefix: '' }
    : { directory: dirname(expanded), prefix: basename(expanded) }
}

export const localProjectFolders = (
  models: ReadonlyArray<ModelCapability>,
  accounts: (cwd?: string) => Effect.Effect<ReadonlyArray<ProviderAccount>> = () =>
    Effect.succeed([]),
  home = homedir(),
) =>
  Layer.effect(
    ProjectFolders,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const projects = catalog.projects.pipe(Effect.mapError(unavailable))
      const saved = catalog.savedProjects.pipe(Effect.mapError(unavailable))
      const ensureListed = (path: string) => listedProject(catalog, path)
      const choices = models.flatMap((model) => (model.retired ? [] : [modelChoice(model)]))

      const threadOptions = (includeAccounts: boolean, cwd?: string) =>
        Effect.map(includeAccounts ? accounts(cwd) : Effect.succeed([]), (connected) => ({
          ...newThreadDefaults,
          models: choices,
          accounts: connected.map(({ provider, id, label }) => ({ provider, id, label })),
        }))

      const directory = (path: string) =>
        fs.stat(path).pipe(
          Effect.map((info) => info.type === 'Directory'),
          Effect.orElseSucceed(() => false),
        )

      const existingFolder = (input: string) =>
        Effect.gen(function* () {
          const path = expandPath(input, home)

          if (!(yield* directory(path))) {
            return yield* new WorkspaceError({ reason: 'InvalidInput' })
          }

          return yield* fs.realPath(path).pipe(Effect.mapError(unavailable))
        })

      const browse = (input: string) =>
        Effect.gen(function* () {
          const target = browseTarget(input, home)
          const prefix = target.prefix.toLowerCase()
          const added = new Set(yield* projects)

          const entries = yield* fs
            .readDirectoryEntries(target.directory)
            .pipe(Effect.orElseSucceed(() => []))

          const candidates = entries
            .filter(
              ({ type }) => type === 'Directory' || type === 'SymbolicLink' || type === 'Unknown',
            )
            .filter(({ name }) => prefix.startsWith('.') || !name.startsWith('.'))
            .filter(({ name }) => name.toLowerCase().startsWith(prefix))
            .map(({ name }) => name)
            .sort((left, right) => left.localeCompare(right))

          const folders: Array<string> = []

          for (const batch of Iterable.chunksOf(candidates, folderLimit)) {
            const valid = yield* Effect.filter(
              batch,
              (name) => directory(join(target.directory, name)),
              { concurrency: 16 },
            )

            folders.push(...valid.slice(0, folderLimit - folders.length))

            if (folders.length === folderLimit) {
              break
            }
          }

          return yield* Effect.forEach(
            folders,
            (name) =>
              Effect.gen(function* () {
                const path = join(target.directory, name)
                const real = yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => path))
                const { git, branch } = yield* readCheckout(real)
                const project = [path, real].find((candidate) => added.has(candidate))

                return {
                  name,
                  path,
                  ...(project !== undefined && project !== path && { project }),
                  git,
                  branch,
                  added: project !== undefined,
                }
              }),
            { concurrency: 16 },
          )
        })

      const local = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
        Effect.provideService(effect, FileSystem.FileSystem, fs)

      const defaults = Effect.gen(function* () {
        const saved = yield* catalog.defaultFolder.pipe(Effect.mapError(unavailable))
        const candidates = [...Option.toArray(saved), join(home, 'Workspaces')]
        const existing = yield* Effect.filter(candidates, directory)

        return { host: machineName(), folder: shownPath(existing[0] ?? home, home) }
      })

      return ProjectFolders.of({
        threadOptions,
        ensureListed,
        newChat: Effect.all({ listed: saved, options: threadOptions(true) }).pipe(
          Effect.map(({ listed, options }) => ({
            ...options,
            host: machineName(),
            projects: listed.map(({ path, name }) => projectChoice(path, name)),
          })),
        ),
        browse: (input) => local(browse(input)),
        add: (input, expectedOrigin) =>
          Effect.gen(function* () {
            const real = yield* existingFolder(input)

            if (
              expectedOrigin &&
              ((yield* insideReservedFolder(fs, home, real)) ||
                (yield* gitHubCheckout(real))?.key !== repositoryKey(expectedOrigin))
            ) {
              return yield* new WorkspaceError({ reason: 'InvalidInput' })
            }

            const name = yield* catalog.addProject(real).pipe(Effect.mapError(unavailable))

            return projectChoice(real, name)
          }),
        list: Effect.map(saved, (listed) =>
          listed.map(({ path, name }) => ({
            ...projectChoice(path, name),
            shown: shownPath(path, home),
          })),
        ),
        rename: (path, name) =>
          Effect.gen(function* () {
            yield* ensureListed(path)

            yield* catalog.renameProject(path, name).pipe(Effect.mapError(unavailable))

            return projectChoice(path, name)
          }),
        remove: (path) =>
          Effect.gen(function* () {
            yield* ensureListed(path)

            yield* catalog.removeProject(path, yield* Clock.currentTimeMillis).pipe(
              Effect.catchTags({
                ThreadSettingsOpenRun: () => Effect.fail(new WorkspaceError({ reason: 'OpenRun' })),
                ProjectHasFailedStart: () => Effect.fail(new WorkspaceError({ reason: 'Busy' })),
                ThreadCatalogError: () => Effect.fail(unavailable()),
              }),
            )
          }),
        restoreThreadProject: (id) =>
          catalog.restoreThreadProject(id).pipe(Effect.mapError(unavailable)),
        defaults,
        setDefaultFolder: (input) =>
          Effect.gen(function* () {
            const real = yield* existingFolder(input)

            yield* catalog.saveDefaultFolder(real).pipe(Effect.mapError(unavailable))

            return { host: machineName(), folder: shownPath(real, home) }
          }),
        inspect: (input) =>
          Effect.gen(function* () {
            const path = expandPath(input, home)
            const exists = yield* fs.exists(path).pipe(Effect.mapError(unavailable))

            return { shown: shownPath(path, home), exists }
          }),
        checkout: (project) =>
          local(
            Effect.gen(function* () {
              yield* ensureListed(project)

              const { git, branch } = yield* readCheckout(project)

              const branches = git
                ? yield* localBranches(project).pipe(Effect.orElseSucceed(() => []))
                : []

              const bases = git
                ? yield* projectBases(project).pipe(Effect.orElseSucceed(() => undefined))
                : undefined

              const paths = yield* catalog.worktrees(project).pipe(Effect.mapError(unavailable))
              const existing = yield* Effect.filter(paths, directory, { concurrency: 16 })

              const worktrees = yield* Effect.forEach(
                existing,
                (path) =>
                  Effect.map(readCheckout(path), ({ branch }) => ({
                    path,
                    name: basename(path),
                    branch,
                  })),
                { concurrency: 16 },
              )

              return {
                project,
                current: branch,
                branches,
                ...(bases?.defaultBranch && { defaultBranch: bases.defaultBranch }),
                remoteBases: [...(bases?.sources.keys() ?? [])],
                worktrees,
              }
            }),
          ),
      })
    }),
  )
