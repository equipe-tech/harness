import type { GitHubRemote } from '@harness/contracts/github-links'
import { Clock, Effect } from 'effect'

import { branchHead, hasWorktreeConfig, readGitRefs, readGitRemotes } from './checkout-refs.ts'
import type { BranchHead, GitRefs, GitRemotes } from './checkout-refs.ts'
import { readCheckout } from './git-checkout.ts'
import type { Repository } from './pull-request-repositories.ts'
import type { ThreadRow } from './pull-request-store.ts'

export type ThreadCheckout = ThreadRow & {
  readonly read: boolean
  readonly branch: string | null
  readonly head: BranchHead | null
}

const remotesLifetime = 5 * 60 * 1000

export const uncheckedThread = (row: ThreadRow): ThreadCheckout => ({
  ...row,
  read: false,
  branch: null,
  head: null,
})

export const makeCheckoutScan = (
  observed: (
    repository: GitHubRemote,
  ) => Pick<Repository, 'defaultBranch' | 'canonical'> | undefined,
) => {
  const defaultOf = (repository: GitHubRemote) => observed(repository)?.defaultBranch

  const followed = (head: BranchHead): BranchHead => ({
    ...head,
    repository: head.repository && (observed(head.repository)?.canonical ?? head.repository),
  })

  const cached = new Map<
    string,
    { readonly at: number; readonly remotes: GitRemotes; readonly perWorktree: boolean }
  >()

  const sharedOf = (project: string, cwd: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const saved = cached.get(project)

      if (saved !== undefined && now - saved.at < remotesLifetime) {
        return saved
      }

      const found = {
        at: now,
        remotes: yield* readGitRemotes(cwd),
        perWorktree: yield* hasWorktreeConfig(cwd),
      }

      cached.set(project, found)

      return found
    })

  const remotesOf = ({ project, cwd }: ThreadRow) =>
    Effect.flatMap(sharedOf(project, cwd), ({ remotes, perWorktree }) =>
      perWorktree ? readGitRemotes(cwd) : Effect.succeed(remotes),
    )

  const scopesOf = (rows: ReadonlyArray<ThreadRow>) =>
    Effect.gen(function* () {
      const projects = new Map(rows.map((row) => [row.project, row.cwd]))
      const separate = new Set<string>()

      yield* Effect.forEach(
        projects,
        ([project, cwd]) =>
          sharedOf(project, cwd).pipe(
            Effect.map(({ perWorktree }) => perWorktree && separate.add(project)),
            Effect.ignore,
          ),
        { concurrency: 4, discard: true },
      )

      return new Map(rows.map((row) => [row.id, separate.has(row.project) ? row.cwd : row.project]))
    })

  const scan = (rows: ReadonlyArray<ThreadRow>) =>
    Effect.gen(function* () {
      const branches = yield* Effect.forEach(
        rows,
        (row) =>
          row.archivedAt === null
            ? Effect.map(readCheckout(row.cwd), ({ branch }) => ({ row, branch }))
            : Effect.succeed({ row, branch: null }),
        { concurrency: 8 },
      )

      const onBranch = branches.flatMap(({ row, branch }) => (branch === null ? [] : [row]))
      const scopes = yield* scopesOf(onBranch)

      const repositories = new Map<
        string,
        { readonly refs: GitRefs; readonly remotes: GitRemotes }
      >()

      yield* Effect.forEach(
        new Map(onBranch.map((row) => [scopes.get(row.id) ?? row.project, row])),
        ([scope, row]) =>
          Effect.all({ refs: readGitRefs(row.cwd), remotes: remotesOf(row) }).pipe(
            Effect.map((found) => repositories.set(scope, found)),
            Effect.ignore,
          ),
        { concurrency: 4, discard: true },
      )

      return branches.map(({ row, branch }): ThreadCheckout => {
        const found = repositories.get(scopes.get(row.id) ?? row.project)

        return {
          ...row,
          read: true,
          branch,
          head:
            branch === null || found === undefined
              ? null
              : followed(branchHead(branch, found.refs, found.remotes, defaultOf)),
        }
      })
    })

  return {
    scan,
    forget: (project: string) => {
      cached.delete(project)
    },
  }
}
