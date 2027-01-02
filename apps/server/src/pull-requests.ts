import type { ThreadId } from '@harness/contracts/ids'
import type {
  FollowedPullRequest,
  LegacyPullRequestBadge,
  MergeOutcome,
  MergePullRequest,
  PullRequest,
  PullRequestBadge,
  PullRequestError,
  PullRequestTarget,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type {
  DiffFiles,
  PullRequestChange,
  PullRequestDetail,
} from '@harness/contracts/pull-request-detail'
import type { PullRequestMatches } from '@harness/contracts/pull-request-search'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Stream } from 'effect'

import type { PullRequestSearch } from './pull-request-search.ts'
import { readOnly } from './workspace-unavailable.ts'

export type LinkChange = { readonly id: ThreadId; readonly target: PullRequestTarget }

export class PullRequests extends Context.Service<
  PullRequests,
  {
    readonly badges: Stream.Stream<ReadonlyArray<PullRequestBadge>, WorkspaceError>
    readonly legacyBadges: Stream.Stream<ReadonlyArray<LegacyPullRequestBadge>, WorkspaceError>
    readonly followed: Stream.Stream<ReadonlyArray<FollowedPullRequest>, WorkspaceError>
    readonly noticed: (target: PullRequestTarget, state: PullRequest['state']) => void
    readonly completionReady: (
      id: ThreadId,
      checkout: {
        readonly cwd: string
        readonly branch: string | null
        readonly commit: string | null
        readonly unpublished: boolean
      },
      snapshots: ReadonlyArray<PullRequest>,
      now: number,
    ) => boolean
    readonly requestMergeTime: (id: ThreadId) => void
    readonly watch: (
      id: ThreadId,
      watchDiff?: boolean,
    ) => Stream.Stream<ThreadEnvironment, WorkspaceError>
    readonly refresh: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly detail: (
      subject: LinkChange,
    ) => Effect.Effect<PullRequestDetail, WorkspaceError | PullRequestError>
    readonly files: (
      subject: LinkChange,
    ) => Effect.Effect<DiffFiles, WorkspaceError | PullRequestError>
    readonly checkoutFiles: (id: ThreadId) => Effect.Effect<DiffFiles, WorkspaceError>
    readonly search: (
      search: PullRequestSearch,
    ) => Effect.Effect<PullRequestMatches, WorkspaceError>
    readonly change: (
      request: LinkChange & { readonly change: PullRequestChange },
    ) => Effect.Effect<void, WorkspaceError | PullRequestError>
    readonly link: (change: LinkChange) => Effect.Effect<void, WorkspaceError | PullRequestError>
    readonly unlink: (change: LinkChange) => Effect.Effect<void, WorkspaceError>
    readonly markReady: (
      change: LinkChange & { readonly head: string },
    ) => Effect.Effect<void, WorkspaceError | PullRequestError>
    readonly merge: (
      request: MergePullRequest,
    ) => Effect.Effect<MergeOutcome, WorkspaceError | PullRequestError>
  }
>()('@harness/server/PullRequests') {
  static readonly readOnly = (
    badges: ReadonlyArray<PullRequestBadge> = [],
    environments: ReadonlyMap<string, ThreadEnvironment> = new Map(),
    followed: ReadonlyArray<FollowedPullRequest> = [],
  ) =>
    Layer.succeed(PullRequests, {
      badges: Stream.concat(Stream.make(badges), Stream.never),
      legacyBadges: Stream.concat(Stream.make([]), Stream.never),
      followed: Stream.concat(Stream.make(followed), Stream.never),
      noticed: () => undefined,
      completionReady: () => false,
      requestMergeTime: () => undefined,
      watch: (id) => {
        const environment = environments.get(id)

        return environment === undefined
          ? Stream.fail(new WorkspaceError({ reason: 'NotFound' }))
          : Stream.concat(Stream.make(environment), Stream.never)
      },
      refresh: () => Effect.void,
      detail: readOnly,
      files: readOnly,
      checkoutFiles: readOnly,
      search: readOnly,
      change: readOnly,
      link: readOnly,
      unlink: readOnly,
      markReady: readOnly,
      merge: readOnly,
    })
}
