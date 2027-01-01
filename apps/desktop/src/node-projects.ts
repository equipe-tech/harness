import { GitHubRemote } from '@harness/contracts/github-links'
import { CloneRepository } from '@harness/contracts/github-repositories'
import type { EnvironmentId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Data, Effect, Option, Schema, Stream } from 'effect'

import { folderOf } from '../../web/src/projects/project-paths.ts'
import { threadReadHeaders } from '../../web/src/workspace/services/thread-headers.ts'
import {
  CloneRepositoryStream,
  requireServerSupport,
  ThreadWatch,
  WorkspaceClient,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { manageNodes } from './node-management.ts'
import {
  invalidProjectInput,
  projectIntent,
  projectRequest,
  projectState,
} from './node-project-thread.ts'

type Intent = Parameters<typeof projectRequest>[0]

type Target = Effect.Success<ReturnType<typeof projectRequest>>

class ProjectError extends Data.TaggedError('ProjectError')<{
  readonly reason: 'TargetExists' | 'CloneFailed' | 'CloneUnconfirmed'
}> {}

const unavailable = () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))

const interrupted = (error: { readonly _tag: string; readonly reason: string }) =>
  error._tag === 'SshError' ||
  ['Unavailable', 'EnvironmentMismatch', 'Unauthorized', 'ServerOutdated'].includes(error.reason)

const listProjects = Effect.flatMap(WorkspaceClient, (client) =>
  requireServerSupport(client.ListProjects()),
)

const adoptProject = Effect.fnUntraced(function* (expectedOrigin: GitHubRemote) {
  const client = yield* WorkspaceClient
  const { folder } = yield* requireServerSupport(client.GetProjectDefaults())
  const path = `${folderOf(folder)}${expectedOrigin.name}`

  const added = yield* requireServerSupport(client.AddProject({ path, expectedOrigin })).pipe(
    Effect.catchIf(
      ({ reason }) => reason === 'NotFound',
      () => Effect.succeed(undefined),
    ),
    Effect.catchIf(
      ({ reason }) => reason === 'InvalidInput',
      () => Effect.fail(new ProjectError({ reason: 'TargetExists' })),
    ),
  )

  return { path, project: added?.path }
})

const clone = Effect.fnUntraced(function* (request: CloneRepository) {
  const stream = yield* CloneRepositoryStream

  const result = yield* requireServerSupport(
    stream(request).pipe(
      Stream.filter((progress) => progress._tag !== 'Cloning'),
      Stream.runHead,
    ),
  )

  if (Option.isNone(result)) {
    return yield* new ProjectError({ reason: 'CloneUnconfirmed' })
  }

  if (result.value._tag === 'Failed') {
    return yield* new ProjectError({ reason: 'CloneFailed' })
  }

  return result.value.project.path
})

const findRepository = Effect.fnUntraced(function* (repository: GitHubRemote) {
  const client = yield* WorkspaceClient
  const account = yield* requireServerSupport(client.GetGitHubStatus())

  if (account._tag !== 'SignedIn' || !account.ready) {
    return yield* new WorkspaceError({ reason: 'InvalidAccount' })
  }

  const { login } = account
  const search = `${repository.owner}/${repository.name}`

  const { repositories } = yield* requireServerSupport(
    client.ListGitHubRepositories({ login, search, page: 1 }),
  )

  const row = repositories.find(
    ({ owner, name }) => `${owner}/${name}`.toLowerCase() === search.toLowerCase(),
  )

  if (!row) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }

  return login
})

export const prepareProject = (remoteProject: GitHubRemote, beforeClone: () => void) =>
  Effect.gen(function* () {
    const { path, project } = yield* adoptProject(remoteProject)

    if (project) {
      return project
    }

    const login = yield* findRepository(remoteProject)

    const request = yield* Schema.decodeUnknownEffect(CloneRepository)({
      ...remoteProject,
      login,
      path,
    }).pipe(Effect.mapError(invalidProjectInput))

    beforeClone()

    return yield* clone(request)
  }).pipe(Effect.timeoutOrElse({ duration: '5 minutes', orElse: unavailable }))

const read = Effect.fnUntraced(function* (target: Target, threadId: ThreadId) {
  const client = yield* WorkspaceClient

  const thread = yield* requireServerSupport(
    client.GetThread({ id: threadId }, { headers: threadReadHeaders }),
  )

  return projectState(target, threadId, thread)
})

export const watchedConfirmation = (target: Target, id: ThreadId, watch: ThreadWatch['Service']) =>
  watch(id).pipe(
    Stream.filter((thread) => !thread.retrying),
    Stream.map((thread) => projectState(target, id, thread)),
    Stream.filter(({ acceptance }) => acceptance === 'Accepted' || acceptance === 'Failed'),
    Stream.runHead,
  )

const confirmation = Effect.fnUntraced(function* (target: Target, id: ThreadId) {
  const state = yield* watchedConfirmation(target, id, yield* ThreadWatch).pipe(
    Effect.timeoutOption('5 seconds'),
    Effect.map(Option.flatten),
  )

  return Option.isSome(state) ? state.value : yield* read(target, id)
})

export const nodeProjects = (directory: string) => {
  const nodes = manageNodes(directory)

  const list = (environmentId: EnvironmentId) =>
    nodes
      .projects(environmentId, listProjects)
      .pipe(Effect.map((projects) => ({ environmentId, projects })))

  const prepare = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    owner: string,
    name: string,
  ) {
    const remoteProject = yield* Schema.decodeUnknownEffect(GitHubRemote)({ owner, name }).pipe(
      Effect.mapError(invalidProjectInput),
    )

    let dispatched = false

    const select = prepareProject(remoteProject, () => {
      dispatched = true
    })

    const project = yield* nodes.projects(environmentId, select).pipe(
      Effect.timeoutOrElse({ duration: '5 minutes', orElse: unavailable }),
      Effect.mapError((error) =>
        dispatched && interrupted(error) ? new ProjectError({ reason: 'CloneUnconfirmed' }) : error,
      ),
    )

    return { environmentId, project, remoteProject }
  })

  const start = Effect.fnUntraced(function* (intent: Intent) {
    const target = yield* projectRequest(intent)
    const { environmentId, request } = target
    let dispatched = false
    let threadId: ThreadId | undefined

    const submit = Effect.gen(function* () {
      const client = yield* WorkspaceClient

      dispatched = true

      threadId = yield* requireServerSupport(client.CreateThread(request))

      return yield* confirmation(target, threadId)
    })

    return yield* nodes.projects(environmentId, submit).pipe(
      Effect.timeoutOrElse({ duration: '45 seconds', orElse: unavailable }),
      Effect.catchIf(
        (error) => dispatched && (threadId !== undefined || interrupted(error)),
        ({ reason }) =>
          Effect.succeed({
            environmentId,
            inputId: request.inputId,
            threadId,
            acceptance: 'Unknown' as const,
            reason,
          }),
      ),
    )
  })

  const status = Effect.fnUntraced(function* (intent: Intent, threadId: ThreadId) {
    const target = yield* projectRequest(intent)

    const lookup = Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const bound = yield* requireServerSupport(client.GetRemoteThreadStart(target.request))

      if (bound !== threadId) {
        return yield* new WorkspaceError({ reason: 'NotFound' })
      }

      return yield* read(target, bound)
    })

    return yield* nodes.projects(target.environmentId, lookup)
  })

  return { list, prepare, intent: projectIntent, start, status }
}
