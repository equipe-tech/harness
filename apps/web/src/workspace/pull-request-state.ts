import { ThreadId } from '@harness/contracts/ids'
import {
  MergePullRequest,
  PullRequestTarget,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { LinkedPullRequest } from '@harness/contracts/pull-request'
import { Schema } from 'effect'

import { mergeLanding } from './pull-request-action.ts'

const MergeMethodChoice = Schema.NullOr(MergePullRequest.fields.method.schema)

export const PullRequestRequest = Schema.Struct({
  id: ThreadId,
  pullRequest: Schema.String,
  kind: Schema.Literals(['Ready', 'Merge', 'Unlink', 'Refresh']),
  status: Schema.Literals(['Pending', 'Done', 'Failed']),
  detail: Schema.String,
})

export type PullRequestRequest = typeof PullRequestRequest.Type

const EnvironmentSnapshot = Schema.Struct({
  id: ThreadId,
  status: Schema.Literals(['Loaded', 'Failed', 'Unsupported']),
  value: Schema.NullOr(ThreadEnvironment),
})

const LinkForm = Schema.Struct({
  text: Schema.String,
  error: Schema.NullOr(Schema.String),
  sending: Schema.Boolean,
})

export type LinkForm = typeof LinkForm.Type

const LandingLayer = Schema.Struct({
  number: Schema.Natural,
  head: Schema.String,
  title: Schema.String,
})

const Landing = Schema.Struct({
  base: Schema.String,
  queued: Schema.Boolean,
  layers: Schema.NonEmptyArray(LandingLayer),
})

export const MergePrompt = Schema.Struct({
  id: ThreadId,
  target: PullRequestTarget,
  ...Landing.fields,
  method: MergeMethodChoice,
  changed: Schema.Boolean,
  sending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
})

export type MergePrompt = typeof MergePrompt.Type

export const PullRequestPanel = Schema.Struct({
  snapshot: Schema.NullOr(EnvironmentSnapshot),
  attempt: Schema.Natural,
  requests: Schema.Array(PullRequestRequest),
  menu: Schema.NullOr(Schema.Struct({ id: ThreadId, pullRequest: Schema.String })),
  links: Schema.Record(Schema.String, LinkForm),
  merge: Schema.NullOr(MergePrompt),
  method: MergeMethodChoice,
  notice: Schema.NullOr(Schema.Struct({ id: ThreadId, text: Schema.String })),
})

export type PullRequestPanel = typeof PullRequestPanel.Type

export const emptyPullRequestPanel: PullRequestPanel = {
  snapshot: null,
  attempt: 0,
  requests: [],
  menu: null,
  links: {},
  merge: null,
  method: null,
  notice: null,
}

export const environmentOf = ({ snapshot }: PullRequestPanel, id: ThreadId) =>
  snapshot?.id === id ? snapshot : null

export const leftThread = (panel: PullRequestPanel): PullRequestPanel => ({
  ...panel,
  menu: null,
  merge: panel.merge?.sending === true ? panel.merge : null,
})

export const shownMergePrompt = ({
  selected,
  composing,
  settings,
  pullRequests,
}: {
  readonly selected: ThreadId | null
  readonly composing: boolean
  readonly settings: unknown
  readonly pullRequests: PullRequestPanel
}) =>
  settings === null && !composing && pullRequests.merge?.id === selected ? pullRequests.merge : null

export const panelOf = (panel: PullRequestPanel, id: ThreadId) => ({
  snapshot: environmentOf(panel, id),
  requests: panel.requests.filter((request) => request.id === id),
  menu: panel.menu?.id === id ? panel.menu.pullRequest : null,
  link: panel.links[id] ?? null,
  notice: panel.notice?.id === id ? panel.notice.text : undefined,
})

export const pullRequestKey = ({ owner, name, number }: PullRequestTarget) =>
  `${owner}/${name}#${number}`

export const linkedByKey = (
  panel: PullRequestPanel,
  id: ThreadId,
  key: string | null,
): LinkedPullRequest | undefined =>
  environmentOf(panel, id)?.value?.pullRequests.find(
    ({ pullRequest }) => pullRequestKey(pullRequest) === key,
  )

export const requestOf = (
  { requests }: PullRequestPanel,
  id: ThreadId,
  key: string,
  kind: PullRequestRequest['kind'],
) =>
  requests.find(
    (request) => request.id === id && request.pullRequest === key && request.kind === kind,
  )

export const withRequest = (
  requests: ReadonlyArray<PullRequestRequest>,
  next: PullRequestRequest,
): ReadonlyArray<PullRequestRequest> => [
  ...requests.filter(
    ({ id, pullRequest, kind }) =>
      id !== next.id || pullRequest !== next.pullRequest || kind !== next.kind,
  ),
  next,
]

export const landingOf = ({ pullRequest }: LinkedPullRequest): typeof Landing.Type => {
  const [first, ...rest] = mergeLanding(pullRequest).map(({ number, head, title }) => ({
    number,
    head,
    title,
  }))

  return {
    base: pullRequest.stack?.source === 'Native' ? pullRequest.stack.base : pullRequest.base,
    queued: pullRequest.usesQueue,
    layers: [first ?? pullRequest, ...rest],
  }
}

const sameLayers = (left: typeof Landing.Type, right: typeof Landing.Type) =>
  left.base === right.base &&
  left.queued === right.queued &&
  left.layers.length === right.layers.length &&
  left.layers.every((layer, index) => {
    const other = right.layers[index]

    return layer.number === other?.number && layer.head === other.head
  })

export const methodFor = (
  { methods, usesQueue }: LinkedPullRequest['pullRequest'],
  preferred: MergePrompt['method'],
) => {
  if (usesQueue) {
    return null
  }

  return preferred !== null && methods.includes(preferred) ? preferred : (methods[0] ?? null)
}

export const followedMerge = (
  prompt: MergePrompt | null,
  id: ThreadId,
  environment: typeof ThreadEnvironment.Type,
): MergePrompt | null => {
  if (prompt?.id !== id || prompt.sending) {
    return prompt
  }

  const linked = environment.pullRequests.find(
    ({ pullRequest }) => pullRequestKey(pullRequest) === pullRequestKey(prompt.target),
  )

  if (linked === undefined) {
    return { ...prompt, changed: true }
  }

  const next = landingOf(linked)
  const method = methodFor(linked.pullRequest, prompt.method)

  return sameLayers(prompt, next) && method === prompt.method
    ? { ...prompt, layers: next.layers }
    : { ...prompt, ...next, method, changed: true }
}
