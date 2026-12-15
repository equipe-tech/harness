import { homedir } from 'node:os'
import { basename } from 'node:path'

import { CloneProgress, GitHubSegment } from '@harness/contracts/github-repositories'
import type {
  CloneRepository,
  GitHubProjectOrigin,
  GitHubRepository,
  GitHubRepositoryList,
  GitHubRepositoryQuery,
} from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectChoice } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Stream,
} from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { discardStaging, publishStaging, stageFolder } from './claimed-folders.ts'
import { git } from './git-checkout.ts'
import { cloneFailure, cloneStep, splitOutput } from './git-clone-output.ts'
import { gh, gitHubHost, gitHubRemote, gitHubSession } from './github-cli.ts'
import { pagesFrom, pageSize, repositoryPage } from './github-repository-page.ts'
import type { RepositoryRow } from './github-repository-page.ts'
import { expandPath, shownPath } from './home-paths.ts'
import { ProjectFolders } from './project-folders.ts'
import { insideReservedFolder } from './reserved-folders.ts'
import { unavailable } from './workspace-unavailable.ts'

const cloneCredentials = ChildProcess.setEnv({
  GIT_ALLOW_PROTOCOL: 'https',
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: `http.https://${gitHubHost}/.extraHeader`,
  GIT_CONFIG_VALUE_0: '',
  GIT_CONFIG_KEY_1: `credential.https://${gitHubHost}.helper`,
  GIT_CONFIG_VALUE_1: '',
  GIT_CONFIG_KEY_2: `credential.https://${gitHubHost}.helper`,
  GIT_CONFIG_VALUE_2: '!gh auth git-credential',
})

const decodeOrganizations = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ login: Schema.String }))),
)

const isSegment = Schema.is(GitHubSegment)

type CloneOutcome =
  | { readonly _tag: 'Failed'; readonly message: string }
  | { readonly _tag: 'Added'; readonly project: ProjectChoice }

const repositoryKey = (owner: string, name: string) => `${owner}/${name}`.toLowerCase()

const checkoutOrigin = (path: string) =>
  Effect.gen(function* () {
    const root = yield* git(path, ['rev-parse', '--show-toplevel'])

    if (root !== path) {
      return undefined
    }

    const remote = gitHubRemote(yield* git(path, ['remote', 'get-url', 'origin']))

    return remote === undefined ? undefined : repositoryKey(remote.owner, remote.name)
  }).pipe(Effect.orElseSucceed(() => undefined))

const pushedAt = (row: RepositoryRow) => {
  const time = row.pushed_at === null ? Number.NaN : Date.parse(row.pushed_at)

  return Number.isNaN(time) ? null : time
}

const repository = (
  row: RepositoryRow,
  added: ReadonlyMap<string, string>,
  home: string,
): GitHubRepository => {
  const project = added.get(repositoryKey(row.owner.login, row.name))

  return {
    owner: row.owner.login,
    name: row.name,
    private: row.private,
    language: row.language,
    pushedAt: pushedAt(row),
    project:
      project === undefined
        ? null
        : { name: basename(project), path: project, shown: shownPath(project, home) },
  }
}

export class GitHubRepositories extends Context.Service<
  GitHubRepositories,
  {
    readonly list: (
      request?: string | GitHubRepositoryQuery,
    ) => Effect.Effect<GitHubRepositoryList, WorkspaceError>
    readonly checkOrigin: (request: GitHubProjectOrigin) => Effect.Effect<boolean, WorkspaceError>
    readonly organizations: (login?: string) => Effect.Effect<ReadonlyArray<string>, WorkspaceError>
    readonly clone: (request: CloneRepository) => Stream.Stream<CloneProgress, WorkspaceError>
  }
>()('@harness/server/GitHubRepositories') {
  static readonly readOnly = (
    list: GitHubRepositoryList,
    organizations: ReadonlyArray<string> = [],
  ) =>
    Layer.succeed(GitHubRepositories, {
      list: () => Effect.succeed(list),
      checkOrigin: ({ owner, name, path }) =>
        Effect.succeed(
          list.repositories.some(
            (row) => row.owner === owner && row.name === name && row.project?.path === path,
          ),
        ),
      organizations: () => Effect.succeed(organizations),
      clone: () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    })

  static readonly make = (command: string, home = homedir()) =>
    Layer.effect(
      GitHubRepositories,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const fs = yield* FileSystem.FileSystem
        const catalog = yield* ThreadCatalog
        const folders = yield* ProjectFolders

        const session = (login?: string) =>
          gitHubSession(command, login).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )

        const organizations = (login?: string) =>
          Effect.gen(function* () {
            const { api } = yield* session(login)

            const rows = yield* pagesFrom(
              (index) =>
                api('user/orgs', [`per_page=${pageSize}`, `page=${index}`], decodeOrganizations),
              Number.POSITIVE_INFINITY,
            )

            return rows.map((row) => row.login).filter(isSegment)
          })

        const checkOrigin = ({ owner, name, path }: GitHubProjectOrigin) =>
          Effect.gen(function* () {
            const paths = yield* catalog.projects.pipe(Effect.mapError(unavailable))

            return (
              paths.includes(path) && (yield* checkoutOrigin(path)) === repositoryKey(owner, name)
            )
          })

        const addedRepositories = Effect.gen(function* () {
          const paths = yield* catalog.projects.pipe(Effect.mapError(unavailable))

          const remotes = yield* Effect.forEach(paths, checkoutOrigin, { concurrency: 8 })

          return new Map(
            paths.flatMap((path, index) => {
              const key = remotes[index]

              return key === undefined ? [] : [[key, path] as const]
            }),
          )
        })

        const list = (request?: string | GitHubRepositoryQuery) =>
          Effect.gen(function* () {
            const query = typeof request === 'object' ? request : undefined
            const { api } = yield* session(typeof request === 'string' ? request : query?.login)

            const { page, added } = yield* Effect.all(
              { page: repositoryPage(api, query), added: addedRepositories },
              { concurrency: 2 },
            )

            const listedAt = yield* Clock.currentTimeMillis

            return {
              listedAt,
              hasMore: page.hasMore,
              repositories: page.rows
                .filter((row) => isSegment(row.owner.login) && isSegment(row.name))
                .map((row) => repository(row, added, home)),
            }
          })

        const cleanUp = (staging: string, target: string) => discardStaging(fs, staging, target)

        const publish = (staging: string, target: string) =>
          publishStaging(fs, staging, target).pipe(
            Effect.andThen(
              folders
                .add(target)
                .pipe(Effect.onError(() => fs.rename(target, staging).pipe(Effect.ignore))),
            ),
            Effect.uninterruptible,
          )

        const runClone = (
          request: CloneRepository,
          token: Redacted.Redacted<string>,
          target: string,
          queue: Queue.Enqueue<CloneProgress, WorkspaceError>,
        ) =>
          Effect.gen(function* () {
            const lines: Array<string> = []
            let pending = ''
            let shown = ''

            const child = yield* spawner.spawn(
              gh(
                command,
                [
                  'repo',
                  'clone',
                  `https://${gitHubHost}/${request.owner}/${request.name}.git`,
                  target,
                  '--',
                  '--progress',
                ],
                'stderr',
                { processGroup: true, token },
              ).pipe(cloneCredentials),
            )

            const report = (line: string) =>
              Option.match(cloneStep(line), {
                onNone: () => {
                  lines.push(line)

                  return Effect.void
                },
                onSome: (step) => {
                  const key = `${step.phase}:${step.percent}`

                  if (key === shown) {
                    return Effect.void
                  }

                  shown = key

                  return Queue.offer(queue, CloneProgress.cases.Cloning.make(step))
                },
              })

            yield* child.stderr.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) => {
                const split = splitOutput(pending, chunk)

                pending = split.pending

                return Effect.forEach(split.lines, report, { discard: true })
              }),
            )

            lines.push(pending)

            const code = yield* child.exitCode

            return code === 0
              ? Option.none()
              : Option.some(
                  cloneFailure(
                    lines.map((line) => line.replaceAll(Redacted.value(token), '[redacted]')),
                  ),
                )
          }).pipe(Effect.scoped, Effect.mapError(unavailable))

        const clone = (request: CloneRepository) =>
          Stream.callback<CloneProgress, WorkspaceError>((queue) =>
            Effect.gen(function* () {
              const target = expandPath(request.path, home)

              if (yield* insideReservedFolder(fs, home, target)) {
                return yield* new WorkspaceError({ reason: 'InvalidInput' })
              }

              const { token } = yield* session(request.login)

              const staging = yield* stageFolder(fs, target)

              const outcome = yield* runClone(request, token, staging, queue).pipe(
                Effect.flatMap((message): Effect.Effect<CloneOutcome, WorkspaceError> =>
                  Option.isSome(message)
                    ? Effect.succeed({ _tag: 'Failed', message: message.value })
                    : Effect.map(publish(staging, target), (project) => ({
                        _tag: 'Added',
                        project,
                      })),
                ),
                Effect.onExit((exit) =>
                  exit._tag === 'Failure' ? cleanUp(staging, target) : Effect.void,
                ),
              )

              const event =
                outcome._tag === 'Failed'
                  ? CloneProgress.cases.Failed.make({
                      message: outcome.message,
                      left: yield* cleanUp(staging, target),
                    })
                  : CloneProgress.cases.Added.make({ project: outcome.project })

              yield* Queue.offer(queue, event)

              yield* Queue.end(queue)
            }).pipe(Effect.catch((error) => Queue.fail(queue, error))),
          )

        return { list, checkOrigin, organizations, clone }
      }),
    )

  static readonly layer = GitHubRepositories.make('gh')
}
