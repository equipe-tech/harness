import { basename } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout, CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { fetchCheckoutBranch } from './checkout-fetch.ts'
import type { PublishFetch } from './checkout-fetch.ts'
import { gitHubCheckout, repositoryKey } from './checkout-refs.ts'
import { isOid, localGit } from './checkout-repair-path.ts'
import { listedProject } from './project-folders.ts'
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

  if (!origin || origin.key !== key) {
    return yield* new WorkspaceError({ reason: 'RemoteMissing' })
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

  const head =
    start.head ??
    (yield* fetchCheckoutBranch(
      request.project,
      'next',
      { remote: 'origin', url: start.url },
      publish,
    ).pipe(
      Effect.flatMap((commit) =>
        catalog.starts
          .pinHead(start.id, request.inputId, commit)
          .pipe(Effect.mapError(unavailable)),
      ),
    ))

  if (!isOid(head)) {
    return yield* invalidRemoteStart()
  }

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

  if (
    !(yield* intactPlacement(request.project, cwd, branch, head, allocation).pipe(
      Effect.mapError(unavailable),
    ))
  ) {
    return yield* new WorkspaceError({ reason: 'WorktreeConflict' })
  }

  return allocation
})
