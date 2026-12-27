import type { GitHubQuota } from '@harness/contracts/github-connection'
import { Option, Schema } from 'effect'

const decodeSample = Schema.decodeUnknownOption(
  Schema.Struct({
    viewer: Schema.Struct({ login: Schema.String }),
    rateLimit: Schema.Struct({
      limit: Schema.Natural,
      remaining: Schema.Natural,
      resetAt: Schema.String,
    }),
  }),
)

const latest = (previous: GitHubQuota | undefined, next: GitHubQuota) => {
  if (previous === undefined || next.resetsAt > previous.resetsAt) {
    return next
  }

  return next.resetsAt === previous.resetsAt && next.remaining < previous.remaining
    ? next
    : previous
}

export const makeGitHubQuotas = () => {
  const quotas = new Map<string, GitHubQuota>()
  let started = 0
  let active: { readonly login: string; readonly request: number } | undefined

  const signedIn = (login: string, request: number | null) => {
    if (request !== null && request > (active?.request ?? 0)) {
      active = { login, request }
    }
  }

  return {
    start: () => ++started,
    signedIn,
    observe: (data: unknown, request: number | null) => {
      const sample = Option.getOrUndefined(decodeSample(data))

      if (sample === undefined) {
        return
      }

      const { viewer, rateLimit } = sample
      const resetsAt = Date.parse(rateLimit.resetAt)

      signedIn(viewer.login, request)

      if (!Number.isNaN(resetsAt)) {
        const { limit, remaining } = rateLimit

        quotas.set(viewer.login, latest(quotas.get(viewer.login), { limit, remaining, resetsAt }))
      }
    },
    current: () => (active === undefined ? undefined : quotas.get(active.login)),
  }
}
