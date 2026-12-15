import { homedir } from 'node:os'
import { join, sep } from 'node:path'

import { ProjectCreation as CreationEvent } from '@harness/contracts/project-creation'
import type { CreateProject, GitHubRefusal } from '@harness/contracts/project-creation'
import { FolderPath } from '@harness/contracts/project-folders'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, FileSystem, Layer, Queue, Redacted, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { discardStaging, publishStaging, stageFolder } from './claimed-folders.ts'
import { git } from './git-checkout.ts'
import { gh, gitHubSession } from './github-cli.ts'
import { GitHubConnection, requireGitHubLogin } from './github-connection.ts'
import { expandPath, shownPath } from './home-paths.ts'
import { ProjectFolders } from './project-folders.ts'
import { unavailable } from './workspace-unavailable.ts'

const messageLimit = 300

const isFolderPath = Schema.is(FolderPath)

type Refusal = { readonly reason: GitHubRefusal; readonly message: string }

const refusalOf = (output: string): Refusal => {
  const message =
    output
      .split(/\r?\n/u)
      .map((line) => line.replace(/^(?:GraphQL|HTTP \d{3}|X|error|ERROR):?\s*/u, '').trim())
      .findLast((line) => line !== '') ?? ''

  const short = message.length > messageLimit ? `${message.slice(0, messageLimit - 1)}…` : message

  if (/already exists/iu.test(output)) {
    return { reason: 'Taken', message: short }
  }

  return /permission|forbidden|not accessible|HTTP 403/iu.test(output)
    ? { reason: 'Forbidden', message: short }
    : { reason: 'Failed', message: short }
}

export class ProjectCreation extends Context.Service<
  ProjectCreation,
  {
    readonly create: (request: CreateProject) => Stream.Stream<CreationEvent, WorkspaceError>
  }
>()('@harness/server/ProjectCreation') {
  static readonly readOnly = Layer.succeed(ProjectCreation, {
    create: () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })

  static readonly make = (command: string, home = homedir()) =>
    Layer.effect(
      ProjectCreation,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const fs = yield* FileSystem.FileSystem
        const folders = yield* ProjectFolders
        const connection = yield* GitHubConnection

        const credential = (login?: string) =>
          gitHubSession(command, login).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.map(({ token }) => token),
          )

        const createRepository = (
          name: string,
          github: NonNullable<CreateProject['github']>,
          verified: Redacted.Redacted<string> | undefined,
          target: string,
        ) =>
          Effect.gen(function* () {
            const token = verified ?? (yield* credential())

            const child = yield* spawner.spawn(
              gh(
                command,
                [
                  'repo',
                  'create',
                  `${github.owner}/${name}`,
                  github.visibility === 'Private' ? '--private' : '--public',
                  '--source',
                  target,
                  '--remote',
                  'origin',
                ],
                'stderr',
                { processGroup: true, token },
              ),
            )

            const output = yield* Stream.mkString(child.stderr.pipe(Stream.decodeText()))
            const code = yield* child.exitCode

            return code === 0
              ? undefined
              : refusalOf(output.replaceAll(Redacted.value(token), '[redacted]'))
          }).pipe(
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: '1 minute',
              orElse: () =>
                Effect.succeed<Refusal>({
                  reason: 'Unanswered',
                  message: 'GitHub did not answer in time.',
                }),
            }),
            Effect.orElseSucceed((): Refusal => ({ reason: 'Failed', message: '' })),
          )

        const createFolder = (target: string) =>
          Effect.flatMap(stageFolder(fs, target), (staging) =>
            git(staging, ['init', '--quiet']).pipe(
              Effect.mapError(unavailable),
              Effect.andThen(publishStaging(fs, staging, target)),
              Effect.onError(() => discardStaging(fs, staging, target)),
            ),
          )

        const realOrSelf = (path: string) =>
          fs.realPath(path).pipe(Effect.orElseSucceed(() => path))

        const insideReservedFolder = (location: string, name: string) =>
          Effect.gen(function* () {
            const target = join(yield* realOrSelf(location), name)

            const reserved = yield* Effect.forEach(['.harness', '.agents'], (folder) =>
              realOrSelf(join(home, folder)),
            )

            return reserved.some(
              (folder) => target === folder || target.startsWith(`${folder}${sep}`),
            )
          })

        const create = (request: CreateProject) =>
          Stream.callback<CreationEvent, WorkspaceError>((queue) =>
            Effect.gen(function* () {
              if (!isFolderPath(join(request.location, request.name))) {
                return yield* new WorkspaceError({ reason: 'InvalidInput' })
              }

              const location = expandPath(request.location, home)
              const target = join(location, request.name)

              if (yield* insideReservedFolder(location, request.name)) {
                return yield* new WorkspaceError({ reason: 'InvalidInput' })
              }

              const { github } = request

              const verified =
                github?.login === undefined
                  ? undefined
                  : yield* credential(github.login).pipe(
                      Effect.tap(requireGitHubLogin(connection.status, github.login)),
                    )

              yield* createFolder(target)

              yield* Queue.offer(
                queue,
                CreationEvent.cases.FolderCreated.make({
                  path: target,
                  shown: shownPath(target, home),
                }),
              )

              if (github !== null) {
                const refusal = yield* createRepository(request.name, github, verified, target)

                if (refusal !== undefined) {
                  yield* Queue.offer(queue, CreationEvent.cases.GitHubFailed.make(refusal))

                  return yield* Queue.end(queue)
                }

                yield* Queue.offer(queue, CreationEvent.cases.GitHubCreated.make({}))
              }

              const project = yield* folders.add(target)

              yield* Queue.offer(queue, CreationEvent.cases.Added.make({ project }))

              yield* Queue.end(queue)
            }).pipe(Effect.catch((error) => Queue.fail(queue, error))),
          )

        return { create }
      }),
    ).pipe(Layer.provide(GitHubConnection.make(command)))

  static readonly layer = ProjectCreation.make('gh')
}
