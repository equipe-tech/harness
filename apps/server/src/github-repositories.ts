import { homedir } from 'node:os'
import { basename, dirname } from 'node:path'

import { CloneProgress, GitHubSegment } from '@harness/contracts/github-repositories'
import type {
  CloneRepository,
  GitHubRepository,
  GitHubRepositoryList,
} from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, FileSystem, Layer, Option, Queue, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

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

const isSegment = Schema.is(GitHubSegment)

const remoteRepository = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u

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
    readonly clone: (request: CloneRepository) => Stream.Stream<CloneProgress, WorkspaceError>
  }
>()('@harness/server/GitHubRepositories') {
  static readonly readOnly = (list: GitHubRepositoryList) =>
    Layer.succeed(GitHubRepositories, {
      list: Effect.succeed(list),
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

        const page = (index: number) =>
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              gh(
                command,
                [
                  'api',
                  '--method',
                  'GET',
                  'user/repos',
                  '-f',
                  `per_page=${pageSize}`,
                  '-f',
                  'sort=pushed',
                  '-f',
                  'affiliation=owner,collaborator,organization_member',
                  '-f',
                  `page=${index}`,
                ],
                'stdout',
              ),
            )

            const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))
            const code = yield* child.exitCode

            return code === 0 ? decodePage(output) : Option.none()
          }).pipe(
            Effect.scoped,
            Effect.mapError(unavailable),
            Effect.flatMap((rows) => Effect.fromOption(rows).pipe(Effect.mapError(unavailable))),
            Effect.timeoutOrElse({
              duration: '30 seconds',
              orElse: () => Effect.fail(unavailable()),
            }),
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
              git(path, ['remote', 'get-url', 'origin']).pipe(
                Effect.map((url) => {
                  const match = remoteRepository.exec(url)

                  return match?.[1] === undefined || match[2] === undefined
                    ? []
                    : [[repositoryKey(match[1], match[2]), path] as const]
                }),
                Effect.orElseSucceed(() => []),
              ),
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

        const claim = (target: string) =>
          fs.makeDirectory(dirname(target), { recursive: true }).pipe(
            Effect.andThen(fs.makeDirectory(target)),
            Effect.mapError((error) =>
              error.reason._tag === 'AlreadyExists'
                ? new WorkspaceError({ reason: 'InvalidInput' })
                : unavailable(),
            ),
          )

        const release = (target: string) =>
          fs.remove(target, { recursive: true }).pipe(Effect.ignore)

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

              yield* claim(target)

              const failure = yield* runClone(request, target, queue).pipe(
                Effect.onExit((exit) =>
                  exit._tag === 'Success' && Option.isNone(exit.value)
                    ? Effect.void
                    : release(target),
                ),
              )

              if (Option.isSome(failure)) {
                yield* Queue.offer(
                  queue,
                  CloneProgress.cases.Failed.make({ message: failure.value }),
                )

                return yield* Queue.end(queue)
              }

              const project = yield* folders.add(target)

              yield* Queue.offer(queue, CloneProgress.cases.Added.make({ project }))

              yield* Queue.end(queue)
            }).pipe(Effect.catch((error) => Queue.fail(queue, error))),
          )

        return { list, clone }
      }),
    )

  static readonly layer = GitHubRepositories.make('gh')
}
