import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Redacted } from 'effect'

import { fetchCheckoutBranch } from './checkout-fetch.ts'
import type { PublishFetch } from './checkout-fetch.ts'
import { defaultRemote, readGitRefs, readGitRemotes } from './checkout-refs.ts'
import type { GitRefs, GitRemotes } from './checkout-refs.ts'
import { branchExists, git, refExists } from './git-checkout.ts'
import type { BranchNamespace } from './git-checkout.ts'
import { peerRepository } from './peer-repository.ts'

export type NewWorktree = Extract<Checkout, { readonly _tag: 'NewWorktree' }>

type BaseSource = { readonly remote: string; readonly branch: string }

type CommittedBase = { readonly namespace: BranchNamespace; readonly branch: string }

export const remoteBranch = (name: string, remotes: GitRemotes): BaseSource | undefined => {
  const [remote] = Array.from(remotes.keys())
    .filter((candidate) => name.startsWith(`${candidate}/`))
    .toSorted((left, right) => right.length - left.length)

  return remote === undefined ? undefined : { remote, branch: name.slice(remote.length + 1) }
}

const sourceOf = (base: string, refs: GitRefs, remotes: GitRemotes): BaseSource | undefined => {
  const local = refs.branches.get(base)

  if (local === undefined) {
    return undefined
  }

  const { upstream } = local

  if (upstream !== undefined && remotes.has(upstream.remote)) {
    return { remote: upstream.remote, branch: upstream.branch }
  }

  const fallback = defaultRemote(remotes)

  return remotes.has(fallback) ? { remote: fallback, branch: base } : undefined
}

const repositoryRefs = (project: string) =>
  Effect.all([readGitRefs(project), readGitRemotes(project)])

const baseSource = (project: string, { base, source }: NewWorktree) =>
  Effect.map(repositoryRefs(project), ([refs, remotes]) => {
    if (source === undefined) {
      return sourceOf(base, refs, remotes)
    }

    return remotes.has(source.remote) ? source : undefined
  })

export const projectBases = (project: string) =>
  repositoryRefs(project).pipe(
    Effect.map(([refs, remotes]) => {
      const sources = new Map<string, BaseSource>()

      for (const base of refs.branches.keys()) {
        const source = sourceOf(base, refs, remotes)

        if (source !== undefined) {
          sources.set(base, source)
        }
      }

      const remote = defaultRemote(remotes)

      return {
        sources,
        defaultBranch: remotes.has(remote) ? refs.defaults.get(remote) : undefined,
      }
    }),
  )

export const baseExists = (project: string, { base, source }: NewWorktree) =>
  source === undefined ? branchExists(project, base) : Effect.succeed(true)

export const committedBase = (project: string, checkout: NewWorktree) =>
  Effect.gen(function* () {
    const { base, fromRemote } = checkout
    const local: CommittedBase = { namespace: 'refs/heads', branch: base }

    if (fromRemote !== true) {
      return local
    }

    const source = yield* baseSource(project, checkout)

    if (source === undefined) {
      return local
    }

    const cached: CommittedBase = {
      namespace: `refs/remotes/${source.remote}`,
      branch: source.branch,
    }

    return (yield* refExists(project, `${cached.namespace}/${cached.branch}`)) ? cached : local
  }).pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })))

const configuredSource = Effect.fnUntraced(function* (project: string, checkout: NewWorktree) {
  const found = yield* baseSource(project, checkout).pipe(
    Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
  )

  if (found === undefined) {
    return yield* new WorkspaceError({ reason: 'RemoteMissing' })
  }

  const url = yield* git(project, ['remote', 'get-url', found.remote]).pipe(
    Effect.mapError(() => new WorkspaceError({ reason: 'RemoteUnavailable' })),
  )

  return { ...found, url: Redacted.make(url) }
})

export const fetchBase = (
  project: string,
  checkout: Checkout,
  publish?: PublishFetch,
  repository?: string,
) =>
  Effect.gen(function* () {
    if (checkout._tag !== 'NewWorktree' || checkout.fromRemote !== true) {
      return Option.none<string>()
    }

    const source = yield* repository === undefined
      ? configuredSource(project, checkout)
      : peerRepository(project, checkout, repository)

    const commit = yield* fetchCheckoutBranch(project, source.branch, source, publish).pipe(
      Effect.mapError((error) =>
        error.reason === 'RemoteBranchMissing' && checkout.source === undefined
          ? new WorkspaceError({ reason: 'RemoteMissing' })
          : error,
      ),
    )

    return Option.some(commit)
  })

export const startCommit = Effect.fnUntraced(function* (
  project: string,
  checkout: NewWorktree,
  fetched: Effect.Effect<Option.Option<string>, WorkspaceError>,
  missing: () => WorkspaceError,
) {
  if (!(yield* baseExists(project, checkout))) {
    return yield* missing()
  }

  const commit = yield* fetched

  if (Option.isSome(commit)) {
    return commit.value
  }

  if (checkout.source !== undefined) {
    return yield* new WorkspaceError({ reason: 'Unavailable' })
  }

  return yield* git(project, ['show-ref', '--verify', '--hash', `refs/heads/${checkout.base}`])
})
