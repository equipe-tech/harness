import { activePullRequest } from '@harness/contracts/pull-request'
import type { LinkedPullRequest, PullRequest } from '@harness/contracts/pull-request'
import { Effect } from 'effect'

import { readGit } from './git-read.ts'

type Restack = LinkedPullRequest['restack']

type Positions = {
  readonly cwd: string
  readonly head: string
  readonly remote: string
}

export const makeRestackReader = () => {
  const known = new Map<string, boolean>()

  const isAncestor = (cwd: string, commit: string, of: string) =>
    Effect.gen(function* () {
      const key = `${commit}:${of}`
      const cached = known.get(key)

      if (cached !== undefined) {
        return cached
      }

      const { code } = yield* readGit(cwd, ['merge-base', '--is-ancestor', commit, of])

      if (code !== 0 && code !== 1) {
        return null
      }

      known.set(key, code === 0)

      return code === 0
    })

  return (pullRequest: PullRequest, { cwd, head, remote }: Positions) =>
    Effect.gen(function* (): Effect.fn.Return<Restack, unknown> {
      const { stack } = pullRequest

      if (stack === null || !activePullRequest(pullRequest)) {
        return null
      }

      const below = stack.layers.slice(0, stack.position - 1)
      const nearest = below.at(-1)

      if (nearest?.state === 'Merged' && (yield* isAncestor(cwd, nearest.head, head))) {
        const base = `refs/remotes/${remote}/${stack.base}^{commit}`
        const tip = yield* readGit(cwd, ['rev-parse', '--verify', '--quiet', base])

        if (tip.code === 0 && (yield* isAncestor(cwd, nearest.head, tip.stdout.trim())) === false) {
          return 'BelowMerged'
        }
      }

      const open = below.findLast(activePullRequest)

      return open !== undefined && (yield* isAncestor(cwd, open.head, head)) === false
        ? 'BelowMoved'
        : null
    }).pipe(Effect.orElseSucceed((): Restack => null))
}
