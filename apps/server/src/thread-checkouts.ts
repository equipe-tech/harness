import type { GitHubRemote } from '@harness/contracts/github-links'
import { Clock, Effect } from 'effect'

import { branchHead, readGitRefs, readGitRemotes } from './checkout-refs.ts'
import type { BranchHead, GitRefs, GitRemotes } from './checkout-refs.ts'
import { readCheckout } from './git-checkout.ts'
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
  observedDefault: (repository: GitHubRemote) => string | undefined,
) => {
  const cached = new Map<string, { readonly at: number; readonly remotes: GitRemotes }>()

  const remotesOf = (project: string, cwd: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const saved = cached.get(project)

      if (saved !== undefined && now - saved.at < remotesLifetime) {
        return saved.remotes
      }

      const remotes = yield* readGitRemotes(cwd)

      cached.set(project, { at: now, remotes })

      return remotes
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

      const projects = new Map(
        branches.flatMap(({ row, branch }) => (branch === null ? [] : [[row.project, row.cwd]])),
      )

      const repositories = new Map<
        string,
        { readonly refs: GitRefs; readonly remotes: GitRemotes }
      >()

      yield* Effect.forEach(
        projects,
        ([project, cwd]) =>
          Effect.all({ refs: readGitRefs(cwd), remotes: remotesOf(project, cwd) }).pipe(
            Effect.map((found) => repositories.set(project, found)),
            Effect.ignore,
          ),
        { concurrency: 4, discard: true },
      )

      return branches.map(({ row, branch }): ThreadCheckout => {
        const found = repositories.get(row.project)

        return {
          ...row,
          read: true,
          branch,
          head:
            branch === null || found === undefined
              ? null
              : branchHead(branch, found.refs, found.remotes, observedDefault),
        }
      })
    })

  return {
    scan,
    remotesOf,
    forget: (project: string) => {
      cached.delete(project)
    },
  }
}
