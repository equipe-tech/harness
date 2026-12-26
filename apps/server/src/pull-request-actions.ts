import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import { PullRequestError } from '@harness/contracts/pull-request'
import type { MergePullRequest, PullRequestTarget } from '@harness/contracts/pull-request'
import type { PullRequestChange } from '@harness/contracts/pull-request-detail'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cause, Clock, Effect, Exit, Fiber, Option, Result } from 'effect'

import { readCheckoutDiff } from './checkout-diff.ts'
import { readGitRemotes, repositoryKey } from './checkout-refs.ts'
import { GitHubPullRequests } from './github-pull-requests.ts'
import type { MergeStart, PullRequestHostFailure } from './github-pull-requests.ts'
import { pullRequestKey } from './pull-request-store.ts'
import type { PullRequestSync } from './pull-request-sync.ts'
import type { LinkChange } from './pull-requests.ts'
import { mergeConcerns, reachablePullRequest, shownPullRequests } from './thread-pull-requests.ts'
import { unavailable } from './workspace-unavailable.ts'

const refused = (detail: string) => new PullRequestError({ reason: 'Refused', detail })

const quietChanges = new Set<PullRequestChange['_tag']>(['Comment', 'Reply', 'View'])

const unfinished = 'The merge did not finish. Check the pull request on GitHub.'

const failureDetail = (failure: PullRequestError | PullRequestHostFailure | undefined) => {
  if (failure === undefined) {
    return unfinished
  }

  return failure._tag === 'PullRequestError' ? failure.detail : failure.hold.reason
}

export const makePullRequestActions = Effect.fnUntraced(function* (sync: PullRequestSync) {
  const github = yield* GitHubPullRequests
  const scope = yield* Effect.scope

  const detached = <A, E>(action: Effect.Effect<A, E>) =>
    Effect.forkIn(action, scope).pipe(Effect.flatMap(Fiber.join))

  const actionable = Effect.fnUntraced(function* (id: ThreadId) {
    const { coordinator, archivedAt } = yield* sync.checkouts.row(id)

    if (coordinator !== null) {
      return yield* new WorkspaceError({ reason: 'WorkerThread' })
    }

    if (archivedAt !== null) {
      return yield* new WorkspaceError({ reason: 'Archived' })
    }
  })

  const linked = Effect.fnUntraced(function* ({ id, target }: LinkChange) {
    yield* actionable(id)

    if (sync.store.links(id).get(pullRequestKey(target))?.dismissed !== 0) {
      return yield* refused('This pull request is not linked to the thread.')
    }
  })

  const reachable = Effect.fnUntraced(function* ({ id, target }: LinkChange) {
    const checkout = yield* sync.checkouts.checkout(id)

    if (!reachablePullRequest(shownPullRequests(checkout, sync.store), target)) {
      return yield* refused('This pull request is not linked to the thread.')
    }
  })

  const dismissFailures = (id: ThreadId) => {
    const checkout = sync.checkouts.find(id)

    const shown = checkout ? shownPullRequests(checkout, sync.store) : []

    for (const [key, merge] of sync.reads.merges) {
      if (merge.state === 'Failed' && mergeConcerns(merge, shown)) {
        sync.reads.merges.delete(key)
      }
    }
  }

  const reread = (id: ThreadId) => sync.refresh(id).pipe(Effect.catchCause(() => Effect.void))

  const hostFailed = (target: PullRequestTarget, failure: PullRequestHostFailure) =>
    sync.failed(target, failure.hold).pipe(Effect.andThen(Effect.fail(unavailable())))

  const rejected = (change: LinkChange, failure: PullRequestError | PullRequestHostFailure) =>
    failure._tag === 'PullRequestHostFailure'
      ? hostFailed(change.target, failure)
      : reread(change.id).pipe(Effect.andThen(Effect.fail(failure)))

  const reading = <A>(
    subject: LinkChange,
    read: Effect.Effect<A, PullRequestError | PullRequestHostFailure>,
  ) =>
    reachable(subject).pipe(
      Effect.andThen(read),
      Effect.catchTag('PullRequestHostFailure', (failure) => hostFailed(subject.target, failure)),
    )

  const detail = (subject: LinkChange) =>
    reading(subject, sync.record(subject.target, github.detail(subject.target)))

  const files = (subject: LinkChange) => reading(subject, github.files(subject.target))

  const checkoutFiles = Effect.fnUntraced(function* (id: ThreadId) {
    const { cwd, head } = yield* sync.checkouts.checkout(id)
    const observed = head?.repository && sync.repositories.find(head.repository)?.defaultBranch

    return yield* readCheckoutDiff(cwd, head?.remote ?? null, observed ?? undefined).pipe(
      Effect.mapError(unavailable),
    )
  })

  const saveLink = (
    { id, target }: LinkChange,
    change: { readonly branch: string | null; readonly dismissed: 0 | 1 },
  ) =>
    Effect.gen(function* () {
      const key = pullRequestKey(target)
      const saved = sync.store.links(id).get(key)

      const written = yield* sync.store
        .save({
          thread: id,
          owner: target.owner,
          name: target.name,
          number: target.number,
          source: change.dismissed === 0 ? 'Manual' : (saved?.source ?? 'Manual'),
          branch: change.branch ?? saved?.branch ?? null,
          dismissed: change.dismissed,
          linkedAt: yield* Clock.currentTimeMillis,
        })
        .pipe(Effect.mapError(unavailable))

      if (!written) {
        return yield* new WorkspaceError({ reason: 'NotFound' })
      }

      sync.audience.publish()

      sync.audience.wake()
    })

  const related = Effect.fnUntraced(function* (
    remotes: ReadonlyArray<GitHubRemote>,
    wanted: string,
  ) {
    const answers = yield* Effect.forEach(remotes, (remote) =>
      Effect.result(
        Effect.map(
          sync.discover(remote),
          ({ parent, canonical }) => parent === wanted || repositoryKey(canonical) === wanted,
        ),
      ),
    )

    if (answers.some((answer) => Result.isSuccess(answer) && answer.success)) {
      return true
    }

    if (answers.some(Result.isFailure)) {
      return yield* unavailable()
    }

    return false
  })

  const link = Effect.fnUntraced(function* (change: LinkChange) {
    const { id, target } = change

    yield* actionable(id)

    dismissFailures(id)

    const { cwd } = yield* sync.checkouts.checkout(id)

    const remotes = yield* readGitRemotes(cwd).pipe(
      Effect.mapError(() => refused('This project has no GitHub repository.')),
    )

    const wanted = repositoryKey(target)

    const repositories = [...remotes.values()].filter((remote) => remote !== null)
    const direct = repositories.some((remote) => repositoryKey(remote) === wanted)

    if (!direct && !(yield* related(repositories, wanted))) {
      return yield* refused('That repository is not a remote of this project.')
    }

    const result = yield* sync.lookup(target).pipe(Effect.mapError(unavailable))

    if (Result.isFailure(result)) {
      return yield* unavailable()
    }

    const found = result.success.pullRequests.get(target.number)

    if (found === undefined) {
      return yield* refused('That pull request does not exist.')
    }

    const { owner, name, number, branch } = found

    yield* saveLink({ id, target: { owner, name, number } }, { branch, dismissed: 0 })
  })

  const unlink = Effect.fnUntraced(function* (change: LinkChange) {
    yield* actionable(change.id)

    dismissFailures(change.id)

    sync.reads.invalidate([pullRequestKey(change.target)])

    yield* saveLink(change, { branch: null, dismissed: 1 })
  })

  const markReady = Effect.fnUntraced(function* (change: LinkChange & { readonly head: string }) {
    yield* linked(change)

    dismissFailures(change.id)

    const keys = [pullRequestKey(change.target)]

    yield* detached(
      Effect.gen(function* () {
        sync.reads.invalidate(keys)

        const result = yield* Effect.result(github.markReady(change.target, change.head))

        sync.reads.invalidate(keys)

        return Result.isFailure(result)
          ? yield* rejected(change, result.failure)
          : yield* reread(change.id)
      }),
    )
  })

  const change = Effect.fnUntraced(function* ({
    change: requested,
    ...subject
  }: LinkChange & { readonly change: PullRequestChange }) {
    yield* actionable(subject.id)

    yield* reachable(subject)

    const keys = [pullRequestKey(subject.target)]
    const quiet = quietChanges.has(requested._tag)

    yield* detached(
      Effect.gen(function* () {
        const result = yield* Effect.result(github.change(subject.target, requested))

        if (!quiet) {
          sync.reads.invalidate(keys)
        }

        if (Result.isFailure(result)) {
          return yield* rejected(subject, result.failure)
        }

        if (!quiet) {
          yield* reread(subject.id)
        }
      }),
    )
  })

  const complete = (
    { id, target }: MergePullRequest,
    completion: NonNullable<MergeStart['completion']>,
  ) =>
    Effect.gen(function* () {
      const key = pullRequestKey(target)

      const exit = yield* Effect.forkChild(completion).pipe(Effect.flatMap(Fiber.await))

      const running = sync.reads.merges.get(key)

      sync.reads.invalidate([key])

      if (Exit.isSuccess(exit)) {
        sync.reads.merges.delete(key)
      } else if (running !== undefined) {
        const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause))

        sync.reads.merges.set(key, { ...running, state: 'Failed', detail: failureDetail(failure) })

        if (failure?._tag === 'PullRequestHostFailure') {
          yield* sync.failed(target, failure.hold)
        }
      }

      sync.audience.publish()

      yield* reread(id)
    })

  const merge = Effect.fnUntraced(function* (request: MergePullRequest) {
    const { id: _, ...order } = request
    const { id, target } = request

    yield* linked(request)

    dismissFailures(id)

    const key = pullRequestKey(target)

    if (sync.reads.merges.get(key)?.state === 'Running') {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    const repository = repositoryKey(target)
    const { number } = target

    const started = { repository, number, state: 'Running' } as const

    const abandon = Effect.sync(() => {
      if (sync.reads.merges.get(key) === started) {
        sync.reads.merges.delete(key)

        sync.audience.publish()
      }
    })

    sync.reads.merges.set(key, started)

    sync.audience.publish()

    sync.audience.wake()

    return yield* detached(
      Effect.gen(function* () {
        sync.reads.invalidate([key])

        const result = yield* Effect.result(github.merge(order))

        sync.reads.invalidate([key])

        if (Result.isSuccess(result) && result.success.completion !== undefined) {
          yield* Effect.forkIn(complete(request, result.success.completion), scope)

          return result.success.outcome
        }

        yield* abandon

        if (Result.isFailure(result)) {
          return yield* rejected(request, result.failure)
        }

        yield* reread(id)

        return result.success.outcome
      }).pipe(Effect.onError(() => abandon)),
    )
  })

  const refresh = (id: ThreadId) =>
    Effect.suspend(() => {
      dismissFailures(id)

      return sync.refresh(id)
    })

  return { refresh, detail, files, checkoutFiles, change, link, unlink, markReady, merge }
})
