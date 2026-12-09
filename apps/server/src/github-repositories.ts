import { homedir } from 'node:os'
import { basename, dirname } from 'node:path'

import { CloneProgress, GitHubSegment } from '@harness/contracts/github-repositories'
import type {
  CloneRepository,
  GitHubRepository,
  GitHubRepositoryList,
} from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectChoice } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, FileSystem, Layer, Option, Queue, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { claimFolder } from './claimed-folders.ts'
import { git } from './git-checkout.ts'
import { cloneFailure, cloneStep, splitOutput } from './git-clone-output.ts'
import { gh } from './github-cli.ts'
import { expandPath, shownPath } from './home-paths.ts'
import { ProjectFolders } from './project-folders.ts'
import { unavailable } from './workspace-unavailable.ts'

const pageSize = 100

const pageLimit = 5

const RepositoryPage = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    owner: Schema.Struct({ login: Schema.String }),
    private: Schema.Boolean,
    language: Schema.NullOr(Schema.String),
    pushed_at: Schema.NullOr(Schema.String),
  }),
)

type RepositoryRow = (typeof RepositoryPage.Type)[number]

const decodePage = Schema.decodeUnknownOption(Schema.fromJsonString(RepositoryPage))

const decodeOrganizations = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ login: Schema.String }))),
)

const isSegment = Schema.is(GitHubSegment)

const remoteRepository =
  /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|(?:[^@/:\s]+@)?github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u

type CloneOutcome =
  | { readonly _tag: 'Failed'; readonly message: string }
  | { readonly _tag: 'Added'; readonly project: ProjectChoice }

const repositoryKey = (owner: string, name: string) => `${owner}/${name}`.toLowerCase()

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
    readonly list: Effect.Effect<GitHubRepositoryList, WorkspaceError>
    readonly organizations: Effect.Effect<ReadonlyArray<string>, WorkspaceError>
    readonly clone: (request: CloneRepository) => Stream.Stream<CloneProgress, WorkspaceError>
  }
>()('@harness/server/GitHubRepositories') {
  static readonly readOnly = (
    list: GitHubRepositoryList,
    organizations: ReadonlyArray<string> = [],
  ) =>
    Layer.succeed(GitHubRepositories, {
      list: Effect.succeed(list),
      organizations: Effect.succeed(organizations),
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

        const api = <A>(
          path: string,
          fields: ReadonlyArray<string>,
          decode: (output: string) => Option.Option<A>,
        ) =>
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              gh(
                command,
                ['api', '--method', 'GET', path, ...fields.flatMap((field) => ['-f', field])],
                'stdout',
              ),
            )

            const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))
            const code = yield* child.exitCode

            return code === 0 ? decode(output) : Option.none()
          }).pipe(
            Effect.scoped,
            Effect.mapError(unavailable),
            Effect.flatMap((value) => Effect.fromOption(value).pipe(Effect.mapError(unavailable))),
            Effect.timeoutOrElse({
              duration: '30 seconds',
              orElse: () => Effect.fail(unavailable()),
            }),
          )

        const page = (index: number) =>
          api(
            'user/repos',
            [
              `per_page=${pageSize}`,
              'sort=pushed',
              'affiliation=owner,collaborator,organization_member',
              `page=${index}`,
            ],
            decodePage,
          )

        const organizations = api('user/orgs', [`per_page=${pageSize}`], decodeOrganizations).pipe(
          Effect.map((rows) => rows.map(({ login }) => login).filter(isSegment)),
        )

        const pages = (
          index: number,
        ): Effect.Effect<ReadonlyArray<RepositoryRow>, WorkspaceError> =>
          Effect.flatMap(page(index), (rows) =>
            rows.length < pageSize || index >= pageLimit
              ? Effect.succeed(rows)
              : Effect.map(pages(index + 1), (rest) => [...rows, ...rest]),
          )

        const addedRepositories = Effect.gen(function* () {
          const paths = yield* catalog.projects.pipe(Effect.mapError(unavailable))

          const remotes = yield* Effect.forEach(
            paths,
            (path) =>
              Effect.gen(function* () {
                const root = yield* git(path, ['rev-parse', '--show-toplevel'])

                if (root !== path) {
                  return []
                }

                const match = remoteRepository.exec(
                  yield* git(path, ['remote', 'get-url', 'origin']),
                )

                return match?.[1] === undefined || match[2] === undefined
                  ? []
                  : [[repositoryKey(match[1], match[2]), path] as const]
              }).pipe(Effect.orElseSucceed(() => [])),
            { concurrency: 8 },
          )

          return new Map(remotes.flat())
        })

        const list = Effect.gen(function* () {
          const { rows, added } = yield* Effect.all(
            { rows: pages(1), added: addedRepositories },
            { concurrency: 2 },
          )

          const listedAt = yield* Clock.currentTimeMillis

          return {
            listedAt,
            repositories: rows
              .filter((row) => isSegment(row.owner.login) && isSegment(row.name))
              .map((row) => repository(row, added, home)),
          }
        })

        const removed = (path: string, recursive: boolean) =>
          fs.remove(path, { recursive, force: true }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )

        const cleanUp = (staging: string, target: string) =>
          Effect.gen(function* () {
            const stagingRemoved = yield* removed(staging, true)
            const targetRemoved = yield* removed(target, false)
            const left = !stagingRemoved || !targetRemoved

            if (left) {
              yield* Effect.logWarning('A failed clone left files behind', { staging, target })
            }

            return left
          })

        const publish = (staging: string, target: string) =>
          fs.stat(target).pipe(
            Effect.flatMap(({ mode }) => fs.chmod(staging, mode & 0o777)),
            Effect.andThen(fs.rename(staging, target)),
            Effect.mapError(unavailable),
            Effect.andThen(
              folders
                .add(target)
                .pipe(Effect.onError(() => fs.rename(target, staging).pipe(Effect.ignore))),
            ),
            Effect.uninterruptible,
          )

        const runClone = (
          request: CloneRepository,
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
                ['repo', 'clone', `${request.owner}/${request.name}`, target, '--', '--progress'],
                'stderr',
                { processGroup: true },
              ),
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

            return code === 0 ? Option.none() : Option.some(cloneFailure(lines))
          }).pipe(Effect.scoped, Effect.mapError(unavailable))

        const clone = (request: CloneRepository) =>
          Stream.callback<CloneProgress, WorkspaceError>((queue) =>
            Effect.gen(function* () {
              const target = expandPath(request.path, home)

              yield* claimFolder(fs, target)

              const staging = yield* fs
                .makeTempDirectory({ directory: dirname(target), prefix: `.${basename(target)}-` })
                .pipe(
                  Effect.mapError(unavailable),
                  Effect.onError(() => removed(target, false)),
                )

              const outcome = yield* runClone(request, staging, queue).pipe(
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

        return { list, organizations, clone }
      }),
    )

  static readonly layer = GitHubRepositories.make('gh')
}
