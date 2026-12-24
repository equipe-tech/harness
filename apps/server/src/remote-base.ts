import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Redacted } from 'effect'

import { fetchCheckoutBranch } from './checkout-fetch.ts'
import { defaultRemote, readGitRefs, readGitRemotes } from './checkout-refs.ts'
import { git, refExists } from './git-checkout.ts'
import type { BranchNamespace } from './git-checkout.ts'

type NewWorktree = Extract<Checkout, { readonly _tag: 'NewWorktree' }>

type BaseSource = { readonly remote: string; readonly branch: string }

type CommittedBase = { readonly namespace: BranchNamespace; readonly branch: string }

export const baseSources = (project: string) =>
  Effect.all([readGitRefs(project), readGitRemotes(project)]).pipe(
    Effect.map(([refs, remotes]) => {
      const fallback = defaultRemote(remotes)
      const sources = new Map<string, BaseSource>()

      for (const [base, { upstream }] of refs.branches) {
        if (upstream !== undefined && remotes.has(upstream.remote)) {
          sources.set(base, { remote: upstream.remote, branch: upstream.branch })
        } else if (remotes.has(fallback)) {
          sources.set(base, { remote: fallback, branch: base })
        }
      }

      return sources
    }),
  )

export const committedBase = (project: string, { base, fromRemote }: NewWorktree) =>
  Effect.gen(function* () {
    const local: CommittedBase = { namespace: 'refs/heads', branch: base }

    if (fromRemote !== true) {
      return local
    }

    const source = (yield* baseSources(project)).get(base)

    if (source === undefined) {
      return local
    }

    const cached: CommittedBase = {
      namespace: `refs/remotes/${source.remote}`,
      branch: source.branch,
    }

    return (yield* refExists(project, `${cached.namespace}/${cached.branch}`)) ? cached : local
  }).pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })))

export const fetchBase = (project: string, checkout: Checkout) =>
  Effect.gen(function* () {
    if (checkout._tag !== 'NewWorktree' || checkout.fromRemote !== true) {
      return Option.none<string>()
    }

    const source = (yield* baseSources(project).pipe(
      Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
    )).get(checkout.base)

    if (source === undefined) {
      return yield* new WorkspaceError({ reason: 'RemoteMissing' })
    }

    const { remote, branch } = source

    const url = yield* git(project, ['remote', 'get-url', remote]).pipe(
      Effect.mapError(() => new WorkspaceError({ reason: 'RemoteUnavailable' })),
    )

    yield* fetchCheckoutBranch(project, branch, { remote, url: Redacted.make(url) }).pipe(
      Effect.mapError((error) =>
        error.reason === 'RemoteBranchMissing'
          ? new WorkspaceError({ reason: 'RemoteMissing' })
          : error,
      ),
    )

    const commit = yield* git(project, [
      'rev-parse',
      '--verify',
      `refs/remotes/${remote}/${branch}^{commit}`,
    ]).pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })))

    return Option.some(commit)
  })
