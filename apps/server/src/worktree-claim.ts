import { Effect } from 'effect'

import type { UpstreamSetting } from './branch-upstream.ts'
import { git, withoutMonitor } from './git-checkout.ts'

export type Allocation = {
  readonly project: string
  readonly path: string
  readonly real: string
  readonly ref: string
  readonly head: string
  readonly token: string
  readonly claim: 'Created' | 'Existing'
  readonly interrupted?: boolean
  readonly upstream?: ReadonlyArray<UpstreamSetting>
}

export const unmovedRef = ({
  project,
  ref,
  head,
  token,
  claim,
}: Pick<Allocation, 'project' | 'ref' | 'head' | 'token' | 'claim'>) =>
  Effect.gen(function* () {
    const direct = yield* git(project, ['for-each-ref', '--format=%(objectname)%00%(symref)', ref])

    if (direct !== `${head}\0`) {
      return false
    }

    if (claim === 'Existing') {
      return true
    }

    const entry = yield* git(project, ['reflog', 'show', '-1', '--format=%H %gs', ref, '--'])

    return entry === `${head} ${token}`
  })

export const unchangedCheckout = (allocation: Allocation) =>
  Effect.gen(function* () {
    const status = yield* git(allocation.real, [
      ...withoutMonitor,
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
    ])

    if (status !== '') {
      return false
    }

    const index = yield* git(allocation.real, ['ls-files', '-v', '-z'])

    return (
      !index.split('\0').some((entry) => /^[a-zS] /u.test(entry)) && (yield* unmovedRef(allocation))
    )
  })
