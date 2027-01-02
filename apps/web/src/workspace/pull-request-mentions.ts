import type { GitHubRemote } from '@harness/contracts/github-links'
import type { PullRequestHold } from '@harness/contracts/pull-request'
import { pullRequestLabel } from '@harness/contracts/pull-request-mention'
import type { PullRequestMention } from '@harness/contracts/pull-request-mention'
import { PullRequestQuery } from '@harness/contracts/pull-request-search'
import type { PullRequestMatch, PullRequestMatches } from '@harness/contracts/pull-request-search'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { ChipLabel } from './chip-text.ts'
import type { DrawerContent, DrawerRow } from './components/ComposerDrawer.ts'
import { clockTime } from './components/MessageTime.ts'
import type { Trigger } from './composer-trigger.ts'
import { ChipTarget } from './message-draft.ts'
import { stateMark } from './pull-request-label.ts'
import { isPullRequestNumber, rankedPullRequests } from './pull-request-ranking.ts'

type PullRequestAnswer = AsyncResult.AsyncResult<PullRequestMatches, WorkspaceError>

export type PullRequestSources = {
  readonly recentPullRequests: PullRequestAnswer
  readonly foundPullRequests: PullRequestAnswer
}

type Draft = { readonly trigger: Trigger; readonly sending: boolean }

const isSearchable = Schema.is(PullRequestQuery)

const typedQuery = ({ trigger, sending }: Draft) =>
  trigger._tag === 'Open' && trigger.character === '#' && !sending ? trigger.query : undefined

export const listsPullRequests = (draft: Draft) => typedQuery(draft) !== undefined

const answerOf = (answer: PullRequestAnswer) =>
  AsyncResult.isSuccess(answer) ? answer.value : undefined

const lookupOf = (query: string, recent: PullRequestAnswer) => {
  if (query === '' || !isSearchable(query) || answerOf(recent)?.repository === null) {
    return undefined
  }

  if (!isPullRequestNumber(query)) {
    return query
  }

  const wanted = Number(query)
  const known = answerOf(recent)?.pullRequests.some(({ number }) => number === wanted) === true

  return known || !Number.isSafeInteger(wanted) || wanted === 0 ? undefined : String(wanted)
}

export const pullRequestLookup = (draft: Draft, recent: PullRequestAnswer) => {
  const query = typedQuery(draft)

  return query === undefined ? undefined : lookupOf(query, recent)
}

export const pullRequestMention = ({
  owner,
  name,
  number,
  title,
  branch,
  base,
  state,
}: PullRequestMention): ChipLabel<ChipTarget> => ({
  label: pullRequestLabel({ number }),
  target: ChipTarget.PullRequest({ owner, name, number, title, branch, base, state }),
})

export const pullRequestMark = (state: PullRequestMention['state']) =>
  stateMark(state, { kind: 'Ready' })

const holdLines: Record<PullRequestHold['reason'], string> = {
  MissingCli: 'Install the GitHub CLI on the server to list pull requests',
  SignedOut: 'Sign in to GitHub in Settings to list pull requests',
  RateLimited: 'GitHub is limiting requests. Try again in a few minutes',
  Refused: 'GitHub refused the request. Check your access to this repository',
  Offline: 'Could not reach GitHub to list pull requests',
}

const holdLine = ({ reason, until }: PullRequestHold) =>
  reason === 'RateLimited' && until !== null
    ? `GitHub is limiting requests. Try again after ${clockTime(until)}`
    : holdLines[reason]

const failureLine = (answer: PullRequestAnswer) => {
  if (!AsyncResult.isFailure(answer)) {
    return undefined
  }

  return Option.getOrUndefined(AsyncResult.error(answer))?.reason === 'ServerOutdated'
    ? 'Update the Harness server to list pull requests'
    : 'Could not list the pull requests'
}

const problemLine = (answers: ReadonlyArray<PullRequestAnswer>) => {
  for (const answer of answers) {
    const value = answerOf(answer)

    if (value?.repository === null) {
      return 'This project has no GitHub repository'
    }

    const line = value?.hold ? holdLine(value.hold) : failureLine(answer)

    if (line !== undefined) {
      return line
    }
  }

  return undefined
}

const isPending = (answer: PullRequestAnswer) => answer.waiting || AsyncResult.isInitial(answer)

const unmatched = (query: string) =>
  query === '' ? 'No pull requests in this repository' : `No pull request matches ${query}`

const waitsFor = (rows: number, resolving: boolean) => {
  if (rows === 0) {
    return { unchosen: 'Send' as const }
  }

  return resolving ? { unchosen: 'Wait' as const } : {}
}

const pathOf = ({ owner, name }: GitHubRemote) => `${owner}/${name}`

const pullRequestRow = <M>(
  pullRequest: PullRequestMatch,
  repository: GitHubRemote | null | undefined,
  picked: (chip: ChipLabel<ChipTarget>) => M,
): DrawerRow<M> => {
  const { icon, tone, text } = pullRequestMark(pullRequest.state)
  const path = pathOf(pullRequest)
  const local = repository && pathOf(repository).toLowerCase() === path.toLowerCase()

  return {
    key: `pull-request:${path}#${pullRequest.number}`,
    icon,
    tone,
    label: pullRequestLabel(pullRequest),
    description: local ? pullRequest.title : `${path} · ${pullRequest.title}`,
    aside: text,
    title: pullRequest.title,
    picked: picked(pullRequestMention(pullRequest)),
  }
}

const answersFor = (
  { recentPullRequests: recent, foundPullRequests: found }: PullRequestSources,
  query: string,
) => {
  if (lookupOf(query, recent) === undefined) {
    return [recent]
  }

  return isPullRequestNumber(query) ? [found, recent] : [found]
}

const isListed = (query: string) => query === '' || isSearchable(query)

export const pullRequestDrawer = <M>(
  sources: PullRequestSources,
  query: string,
  picked: (chip: ChipLabel<ChipTarget>) => M,
): DrawerContent<M> => {
  const answers = answersFor(sources, query)
  const searching = answers.some(isPending)
  const known = [sources.recentPullRequests, ...answers].map(answerOf).find(Boolean)
  const found = answers.flatMap((answer) => answerOf(answer)?.pullRequests ?? [])
  const listed = isListed(query) ? rankedPullRequests(found, known?.linked ?? [], query) : []
  const rows = listed.map((pullRequest) => pullRequestRow(pullRequest, known?.repository, picked))
  const problem = searching ? undefined : problemLine(answers)
  const line = searching ? 'Finding pull requests…' : unmatched(query)

  return {
    groups: [{ label: 'Pull requests', rows }],
    empty: problem ?? line,
    searching,
    ...(problem !== undefined && { status: problem }),
    ...waitsFor(rows.length, searching && isPullRequestNumber(query)),
  }
}
