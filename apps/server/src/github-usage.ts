import type { GitHubUsage } from '@harness/contracts/github-connection'
import { Option, Schema } from 'effect'

const Resource = Schema.Struct({
  limit: Schema.Natural,
  remaining: Schema.Natural,
  reset: Schema.Number,
})

const decodeLimits = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ resources: Schema.Struct({ core: Resource, graphql: Resource }) }),
  ),
)

const quotaOf = ({ limit, remaining, reset }: typeof Resource.Type) => ({
  limit,
  remaining,
  resetsAt: reset * 1000,
})

export const decodeGitHubUsage = (output: string): Option.Option<GitHubUsage> =>
  Option.map(decodeLimits(output), ({ resources }) => ({
    graphql: quotaOf(resources.graphql),
    rest: quotaOf(resources.core),
  }))
