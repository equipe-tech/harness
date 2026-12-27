import { InputId, ThreadId } from '@harness/contracts/ids'
import { activePullRequest } from '@harness/contracts/pull-request'
import {
  MergePullRequest,
  PullRequestTarget,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { LinkedPullRequest, PullRequest } from '@harness/contracts/pull-request'
import { Schema } from 'effect'

import { primaryPullRequest } from './pull-request-action.ts'
import { emptyPullRequestPage, openedPage, PullRequestPage } from './pull-request-page.ts'
import type { ShownPullRequest } from './pull-request-page.ts'
import type { ThreadDraft } from './thread-draft.ts'

const MergeMethodChoice = Schema.NullOr(MergePullRequest.fields.method.schema)

export const PullRequestRequest = Schema.Struct({
  id: ThreadId,
  pullRequest: Schema.String,
  kind: Schema.Literals(['Ready', 'Merge', 'Unlink', 'Refresh']),
  status: Schema.Literals(['Pending', 'Done', 'Confirming', 'Failed']),
  detail: Schema.String,
})

export type PullRequestRequest = typeof PullRequestRequest.Type

const EnvironmentSnapshot = Schema.Struct({
  id: ThreadId,
  status: Schema.Literals(['Loaded', 'Failed', 'Unsupported']),
  value: Schema.NullOr(ThreadEnvironment),
  current: Schema.Boolean,
})

const LinkForm = Schema.Struct({
  text: Schema.String,
  error: Schema.NullOr(Schema.String),
  submission: Schema.NullOr(Schema.Natural),
})

export type LinkForm = typeof LinkForm.Type

const Landing = Schema.Struct({
  base: Schema.String,
  queued: Schema.Boolean,
  head: Schema.String,
  title: Schema.String,
})

export const MergePrompt = Schema.Struct({
  id: ThreadId,
  target: PullRequestTarget,
  ...Landing.fields,
  method: MergeMethodChoice,
  changed: Schema.Boolean,
  reload: Schema.NullOr(Schema.Natural),
  sending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
})

export type MergePrompt = typeof MergePrompt.Type

const AgentDelivery = Schema.Struct({ inputId: InputId, confirmed: Schema.Boolean })

export const PullRequestPanel = Schema.Struct({
  snapshot: Schema.NullOr(EnvironmentSnapshot),
  attempt: Schema.Natural,
  requests: Schema.Array(PullRequestRequest),
  menu: Schema.NullOr(Schema.Struct({ id: ThreadId, pullRequest: Schema.String })),
  links: Schema.Record(Schema.String, LinkForm),
  submissions: Schema.Natural,
  merge: Schema.NullOr(MergePrompt),
  method: MergeMethodChoice,
  notice: Schema.NullOr(Schema.Struct({ id: ThreadId, text: Schema.String })),
  deliveries: Schema.Record(Schema.String, AgentDelivery),
  page: PullRequestPage,
})

export type PullRequestPanel = typeof PullRequestPanel.Type

export const emptyPullRequestPanel: PullRequestPanel = {
  snapshot: null,
  attempt: 0,
  requests: [],
  menu: null,
  links: {},
  submissions: 0,
  merge: null,
  method: null,
  notice: null,
  deliveries: {},
  page: emptyPullRequestPage,
}

export const environmentOf = ({ snapshot }: PullRequestPanel, id: ThreadId) =>
  snapshot?.id === id ? snapshot : null

export const currentEnvironment = (panel: PullRequestPanel, id: ThreadId) => {
  const snapshot = environmentOf(panel, id)

  return snapshot?.current === true ? snapshot.value : null
}

export const leftThread = (panel: PullRequestPanel): PullRequestPanel => ({
  ...panel,
  menu: null,
  merge: panel.merge?.sending === true ? panel.merge : null,
  page: openedPage(panel.page, null),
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

export const confirmedAgentDelivery = (panel: PullRequestPanel, id: ThreadId, inputId: InputId) => {
  const { deliveries } = panel

  return deliveries[id]?.inputId === inputId
    ? { ...panel, deliveries: { ...deliveries, [id]: { inputId, confirmed: true } } }
    : panel
}

const deliveryText = (delivery: typeof AgentDelivery.Type, draft: ThreadDraft) => {
  if (delivery.confirmed) {
    return 'Sent to the agent.'
  }

  if (draft.submission?.input.inputId !== delivery.inputId) {
    return undefined
  }

  if (draft.sending) {
    return 'Sending to the agent…'
  }

  if (draft.outbox !== null) {
    return 'Waiting for delivery.'
  }

  return draft.error === null ? undefined : 'Could not confirm delivery.'
}

export const pullRequestNotice = (
  { notice, deliveries }: PullRequestPanel,
  id: ThreadId,
  draft: ThreadDraft,
) => {
  const feedback = notice?.id === id ? notice.text : undefined
  const delivery = deliveries[id]
  const status = delivery && deliveryText(delivery, draft)

  return feedback && status ? `${feedback} ${status}` : (feedback ?? status)
}

export const panelOf = (panel: PullRequestPanel, id: ThreadId, draft: ThreadDraft) => ({
  snapshot: environmentOf(panel, id),
  requests: panel.requests.filter((request) => request.id === id),
  menu: panel.menu?.id === id ? panel.menu.pullRequest : null,
  link: panel.links[id] ?? null,
  notice: pullRequestNotice(panel, id, draft),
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

export const reachesPullRequest = (
  pullRequests: ReadonlyArray<LinkedPullRequest>,
  target: PullRequestTarget,
) => {
  const key = pullRequestKey(target)

  return pullRequests.some(
    ({ pullRequest: { owner, name, number, stack } }) =>
      pullRequestKey({ owner, name, number }) === key ||
      stack?.layers.some((layer) => pullRequestKey({ owner, name, number: layer.number }) === key),
  )
}

export const shownPullRequest = (
  panel: PullRequestPanel,
  id: ThreadId,
  badged: number | undefined,
): ShownPullRequest | undefined => {
  const { shown } = panel.page

  if (shown?.id === id) {
    const { target } = shown

    return { target, linked: linkedByKey(panel, id, pullRequestKey(target)) }
  }

  const linked = primaryPullRequest(environmentOf(panel, id)?.value?.pullRequests ?? [], badged)

  if (linked === undefined) {
    return undefined
  }

  const { owner, name, number } = linked.pullRequest

  return { target: { owner, name, number }, linked }
}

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

type Merge = (typeof ThreadEnvironment.Type)['merge']

const unreflected = {
  Ready: ({ state }: PullRequest) => state === 'Draft',
  Merge: (pullRequest: PullRequest, merge: Merge) =>
    activePullRequest(pullRequest) &&
    pullRequest.queue === null &&
    (merge?.state !== 'Failed' || merge.number !== pullRequest.number),
  Unlink: () => true,
  Refresh: () => false,
}

export const awaits = (
  { pullRequests, merge }: typeof ThreadEnvironment.Type,
  { pullRequest: key, kind }: PullRequestRequest,
) =>
  pullRequests.some(
    ({ pullRequest }) =>
      pullRequestKey(pullRequest) === key && unreflected[kind](pullRequest, merge),
  )

export const landingOf = ({ pullRequest }: LinkedPullRequest): typeof Landing.Type => ({
  base: pullRequest.stack?.source === 'Native' ? pullRequest.stack.base : pullRequest.base,
  queued: pullRequest.usesQueue,
  head: pullRequest.head,
  title: pullRequest.title,
})

const sameLanding = (left: typeof Landing.Type, right: typeof Landing.Type) =>
  left.base === right.base && left.queued === right.queued && left.head === right.head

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

  return sameLanding(prompt, next) && method === prompt.method
    ? { ...prompt, title: next.title }
    : { ...prompt, ...next, method, changed: true }
}
