import type { GitHubRemote } from '@harness/contracts/github-links'
import { PullRequestTarget } from '@harness/contracts/pull-request'
import { Option, Schema } from 'effect'

const patterns = [
  /^https:\/\/(?:www\.)?github\.com\/(?<owner>[^/\s]+)\/(?<name>[^/\s]+)\/pull\/(?<number>\d+)(?:[/?#]\S*)?$/iu,
  /^(?<owner>[^/\s#]+)\/(?<name>[^/\s#]+)#(?<number>\d+)$/u,
  /^#?(?<number>\d+)$/u,
]

const decodeTarget = Schema.decodeUnknownOption(PullRequestTarget)

const unreadable = 'Enter a number, owner/repo#number or a pull request URL.'

export const pullRequestReference = (
  text: string,
  repository: GitHubRemote | null,
): { readonly target: PullRequestTarget } | { readonly error: string } => {
  const trimmed = text.trim()
  const groups = patterns.map((pattern) => pattern.exec(trimmed)?.groups).find(Boolean)

  if (groups === undefined) {
    return { error: unreadable }
  }

  const owner = groups.owner ?? repository?.owner
  const name = groups.name ?? repository?.name

  if (owner === undefined || name === undefined) {
    return { error: 'This folder has no GitHub repository. Use owner/repo#number or a URL.' }
  }

  const target = decodeTarget({ owner, name, number: Number(groups.number) })

  return Option.isSome(target) ? { target: target.value } : { error: unreadable }
}
