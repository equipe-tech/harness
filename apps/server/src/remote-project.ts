import { basename } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout, CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Redacted } from 'effect'

import { pristineBranch } from './automatic-branch.ts'
import type { PublishFetch } from './checkout-fetch.ts'
import { gitHubCheckout, repositoryKey } from './checkout-refs.ts'
import { conflict, localGit } from './checkout-repair-path.ts'
import { listedProject } from './project-folders.ts'
import { reserveRemoteCommit } from './remote-start-pin.ts'
import { unavailable } from './workspace-unavailable.ts'
import { intactPlacement } from './worktree-allocation.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

const invalidRemoteStart = () => new WorkspaceError({ reason: 'InvalidInput' })

export const remoteCheckout = (choice: Checkout) =>
  choice._tag === 'NewWorktree' &&
  choice.base === 'next' &&
  choice.fromRemote === true &&
  choice.source?.remote === 'origin' &&
  choice.source.branch === 'next'

export const checkRemoteSource = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  source: ThreadId,
  request: CreateThread,
) {
  const saved = yield* catalog.starts.remote(source).pipe(Effect.mapError(unavailable))

  if (Option.isNone(saved)) {
    if (request.remoteProject) {
      return yield* invalidRemoteStart()
    }

    return
  }

  if (
    !request.remoteProject ||
    !remoteCheckout(request.checkout) ||
    repositoryKey(saved.value) !== repositoryKey(request.remoteProject)
  ) {
    return yield* invalidRemoteStart()
  }
})

const repositoryTransport = (url: Redacted.Redacted<string>) =>
  /^(?:(?:https|ssh):\/\/|(?:[^@/:\s]+@)?github\.com:)/u.test(Redacted.value(url))

export const nodeProjectCheckout = (project: string) =>
  Effect.map(gitHubCheckout(project), (origin) => ({
    project,
    current: null,
    branches: [],
    worktrees: [],
    ...(origin && repositoryTransport(origin.url) && { remoteProject: origin.remote }),
  }))

const boundStart = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  id: ThreadId | undefined,
  request: CreateThread,
) {
  if (!id || !request.remoteProject || !remoteCheckout(request.checkout)) {
    return yield* invalidRemoteStart()
  }

  const found = yield* catalog.starts.remote(id).pipe(Effect.mapError(unavailable))
  const key = repositoryKey(request.remoteProject)

  if (Option.isNone(found) || repositoryKey(found.value) !== key) {
    return yield* invalidRemoteStart()
  }

  yield* listedProject(catalog, request.project)

  const origin = yield* gitHubCheckout(request.project)

  if (!origin || origin.key !== key || !repositoryTransport(origin.url)) {
    return yield* new WorkspaceError({ reason: 'RemoteMissing' })
  }

  if (yield* localGit(request.project, ['replace', '--list'])) {
    return yield* conflict()
  }

  return { ...found.value, id, url: origin.url }
})

export const prepareRemoteBase = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  id: ThreadId | undefined,
  request: CreateThread,
  publish?: PublishFetch,
) {
  const start = yield* boundStart(catalog, id, request)

  const head = yield* reserveRemoteCommit(catalog.starts, request, start, publish)

  return { head, allocation: start.allocation }
})

export const verifyRemotePlacement = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  id: ThreadId | undefined,
  request: CreateThread,
  cwd: string,
  reclaim: WorktreeReclaim['Service'],
) {
  const { head, allocation } = yield* boundStart(catalog, id, request)

  if (!head || basename(cwd) !== allocation) {
    return yield* invalidRemoteStart()
  }

  if (!(yield* reclaim.linked(request.project, cwd))) {
    return yield* invalidRemoteStart()
  }

  const branch = yield* localGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])

  const renamed = (token: string) =>
    catalog.branches.find(cwd).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(false),
          onSome: (record) =>
            record.owner === id &&
            record.project === request.project &&
            record.branch === branch &&
            record.head === head &&
            record.token === token
              ? pristineBranch(record)
              : Effect.succeed(false),
        }),
      ),
      Effect.orElseSucceed(() => false),
    )

  if (
    !(yield* intactPlacement(request.project, cwd, branch, head, allocation, renamed).pipe(
      Effect.mapError(unavailable),
    ))
  ) {
    return yield* new WorkspaceError({ reason: 'WorktreeConflict' })
  }

  return allocation
})
