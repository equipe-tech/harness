import type { PullRequestTarget } from '@harness/contracts/pull-request'
import type { PullRequestMatch } from '@harness/contracts/pull-request-search'

import { foldText, queryWords } from './palette-ranking.ts'

const resultLimit = 12

type Matches = ReadonlyArray<PullRequestMatch>

const keyOf = ({ owner, name, number }: PullRequestTarget) =>
  `${owner}/${name}#${number}`.toLowerCase()

export const isPullRequestNumber = (query: string) => /^\d+$/u.test(query)

const numberMatches = (found: Matches, linked: Matches, query: string): Matches => {
  const wanted = isPullRequestNumber(query) ? Number(query) : Number.NaN
  const isExact = ({ number }: PullRequestMatch) => number === wanted

  const matches = (pullRequest: PullRequestMatch) =>
    isExact(pullRequest) || String(pullRequest.number).includes(query)

  const first = linked.filter(matches)
  const linkedKeys = new Set(first.map(keyOf))
  const unique = new Map<string, PullRequestMatch>()

  for (const pullRequest of [...found.filter(matches), ...first]) {
    if (!unique.has(keyOf(pullRequest))) {
      unique.set(keyOf(pullRequest), pullRequest)
    }
  }

  const isLinked = (pullRequest: PullRequestMatch) => linkedKeys.has(keyOf(pullRequest))

  return [...unique.values()].sort(
    (left, right) =>
      Number(isExact(right)) - Number(isExact(left)) ||
      Number(isLinked(right)) - Number(isLinked(left)) ||
      right.updatedAt - left.updatedAt,
  )
}

const scoreOf = ({ title, branch, author, owner, name }: PullRequestMatch, needle: string) => {
  const folded = foldText(title)

  const tests: ReadonlyArray<boolean> = [
    folded === needle,
    folded.includes(needle),
    foldText(branch).includes(needle),
    foldText(author ?? '').includes(needle),
    foldText(`${owner}/${name}`).includes(needle),
    true,
  ]

  return tests.indexOf(true)
}

const ranked = (found: Matches, query: string): Matches => {
  const needle = foldText(query)

  return found
    .map((pullRequest) => ({ pullRequest, score: scoreOf(pullRequest, needle) }))
    .sort(
      (left, right) =>
        left.score - right.score || right.pullRequest.updatedAt - left.pullRequest.updatedAt,
    )
    .map(({ pullRequest }) => pullRequest)
}

const textMatches = (found: Matches, linked: Matches, query: string): Matches => {
  const byKey = new Map(found.map((pullRequest) => [keyOf(pullRequest), pullRequest]))
  const words = queryWords(query)

  const first = linked.flatMap((pullRequest) => {
    const match = byKey.get(keyOf(pullRequest))

    if (match !== undefined) {
      return [match]
    }

    const { number, title, owner, name, branch, base } = pullRequest
    const text = foldText(`#${number} ${title} ${owner}/${name} ${branch} ${base}`)

    return words.every((word) => text.includes(word)) ? [pullRequest] : []
  })

  const linkedKeys = new Set(first.map(keyOf))

  return [
    ...first,
    ...ranked(found, query).filter((pullRequest) => !linkedKeys.has(keyOf(pullRequest))),
  ]
}

export const rankedPullRequests = (found: Matches, linked: Matches, query: string): Matches =>
  (query === '' || isPullRequestNumber(query) ? numberMatches : textMatches)(
    found,
    linked,
    query,
  ).slice(0, resultLimit)
