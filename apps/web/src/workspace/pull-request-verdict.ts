import type { GitHubRemote } from '@harness/contracts/github-links'
import { activePullRequest, blockingLayer } from '@harness/contracts/pull-request'
import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestHold,
  PullRequestLayer,
} from '@harness/contracts/pull-request'
import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'

import { counted, listed } from './count-label.ts'
import { fileName } from './file-mentions.ts'
import { actionLabel, elsewhere, mergeable, mergeLanding } from './pull-request-action.ts'
import type { AgentAction, PullRequestAction } from './pull-request-action.ts'
import { groupedActivity } from './pull-request-activity.ts'
import type { ActivityGroup } from './pull-request-activity.ts'
import { checkCounts, checkKind, checksLabel, passedNote } from './pull-request-checks.ts'
import { holdText } from './pull-request-label.ts'
import { activityAge } from './thread-summary.ts'

export type Tone = 'Ready' | 'Failed' | 'Waiting' | 'Running' | 'Progress' | 'Merged' | 'Quiet'

export type Step =
  | PullRequestAction
  | { readonly _tag: 'Logs'; readonly url: string }
  | { readonly _tag: 'Reply'; readonly conversation: string }
  | { readonly _tag: 'Reopen' }
  | { readonly _tag: 'DeleteBranch' }
  | { readonly _tag: 'RequestReview' }
  | { readonly _tag: 'Retry' }
  | { readonly _tag: 'Connections' }

export type VerdictStep = {
  readonly label: string
  readonly step: Step
  readonly look: 'primary' | 'secondary' | 'ghost'
}

export type Verdict = {
  readonly tone: Tone
  readonly title: string | null
  readonly note: string
  readonly steps: ReadonlyArray<VerdictStep>
}

type VerdictScope = {
  readonly linked: LinkedPullRequest
  readonly owned: boolean
  readonly detail: PullRequestDetail | null
  readonly hold: PullRequestHold | null
  readonly repository: GitHubRemote | null
  readonly merging: boolean
  readonly now: number
  readonly time: (at: number) => string
}

type Conversation = Extract<ActivityGroup, { _tag: 'Conversation' }>

const quoteLength = 80

export const placeLabel = ({ path, line }: Pick<Conversation, 'path' | 'line'>) =>
  line === null ? path : `${path}:${line}`

export const age = (at: number, now: number) => `${activityAge(at, now)} ago`

const act = (label: string, step: Step, look: VerdictStep['look'] = 'primary'): VerdictStep => ({
  label,
  step,
  look,
})

const agentStep = (
  { linked, repository }: VerdictScope,
  label: string,
  action: AgentAction,
  look: VerdictStep['look'] = 'primary',
): ReadonlyArray<VerdictStep> => {
  if (linked.current) {
    return [act(label, { _tag: 'Agent', action }, look)]
  }

  return elsewhere(linked, repository).map((step) => act(actionLabel(step), step, 'secondary'))
}

const layerTrouble = (layer: PullRequestLayer) => {
  if (layer.state === 'Draft') {
    return 'is a draft'
  }

  if (layer.merge === 'Conflict') {
    return 'has conflicts'
  }

  if (layer.checks === 'Failing') {
    return 'has failing checks'
  }

  return layer.review === 'ChangesRequested' ? 'has changes requested' : 'has unresolved comments'
}

export const landingNumbers = (pullRequest: PullRequest) =>
  mergeLanding(pullRequest).map(({ number }) => `#${number}`)

const unreachable = ({ hold, linked, now, time }: VerdictScope): Verdict | undefined => {
  if (hold === null) {
    return undefined
  }

  const { observedAt } = linked.pullRequest
  const signedOut = hold.reason === 'SignedOut' || hold.reason === 'MissingCli'

  return {
    tone: 'Quiet',
    title: hold.reason === 'RateLimited' ? 'GitHub rate limit reached' : 'Couldn’t reach GitHub',
    note:
      hold.reason === 'Offline'
        ? `Showing what loaded ${age(observedAt, now)}`
        : holdText(hold, observedAt, time),
    steps: [
      act('Retry', { _tag: 'Retry' }, 'secondary'),
      ...(signedOut || hold.reason === 'Offline'
        ? [act('Open Connections', { _tag: 'Connections' }, 'ghost')]
        : []),
    ],
  }
}

const merged = ({ linked, owned, detail, now }: VerdictScope): Verdict => {
  const { number, base, stack } = linked.pullRequest

  const landed = (stack?.layers.slice(0, stack.position - 1) ?? [])
    .filter(({ state }) => state === 'Merged')
    .map((layer) => `#${layer.number}`)

  return {
    tone: 'Merged',
    title: `Merged into ${stack?.base ?? base}`,
    note: [
      `Landed ${listed([...landed, `#${number}`])}`,
      detail?.ended && age(detail.ended.at, now),
    ]
      .filter(Boolean)
      .join(' · '),
    steps: [
      ...(owned ? [act('Archive thread', { _tag: 'Archive' }, 'secondary')] : []),
      ...(detail?.canDeleteBranch ? [act('Delete branch', { _tag: 'DeleteBranch' }, 'ghost')] : []),
    ],
  }
}

const closed = ({ detail, now }: VerdictScope): Verdict => ({
  tone: 'Failed',
  title: 'Closed without merging',
  note: detail?.ended
    ? `${detail.ended.by ?? 'Someone'} closed this ${age(detail.ended.at, now)}`
    : '',
  steps: detail?.canReopen ? [act('Reopen', { _tag: 'Reopen' }, 'secondary')] : [],
})

const restack = (scope: VerdictScope): Verdict => ({
  tone: 'Progress',
  title: 'Restack needed',
  note:
    scope.linked.restack === 'BelowMerged'
      ? 'A layer below merged, and this branch still carries its commits.'
      : 'A layer below moved, and this branch still carries its old commits.',
  steps: agentStep(scope, 'Ask agent to restack', 'Restack'),
})

const conflicts = (scope: VerdictScope): Verdict => ({
  tone: 'Failed',
  title: `Conflicts with ${scope.linked.pullRequest.base}`,
  note: 'It cannot merge until they are resolved',
  steps: agentStep(scope, 'Ask agent to rebase', 'Conflicts'),
})

const failing = (scope: VerdictScope): Verdict => {
  const { pullRequest } = scope.linked
  const runs = pullRequest.checkRuns.filter(({ state }) => state === 'Failing')
  const url = runs.find((run) => run.url !== null)?.url
  const approval = runs.every((run) => checkKind(run) === 'ActionRequired')

  if (approval && runs.length > 0) {
    return {
      tone: 'Waiting',
      title: checksLabel(pullRequest),
      note: runs.map(({ name }) => name).join(', '),
      steps: url ? [act('Approve on GitHub', { _tag: 'Logs', url })] : [],
    }
  }

  return {
    tone: 'Failed',
    title: checksLabel(pullRequest),
    note: runs
      .map(({ name, summary }) => (summary === undefined ? name : `${name} · ${summary}`))
      .join(', '),
    steps: [
      ...agentStep(scope, 'Fix CI', 'Checks'),
      ...(url ? [act('View logs', { _tag: 'Logs', url }, 'ghost')] : []),
    ],
  }
}

const openConversation = (detail: PullRequestDetail | null) =>
  detail === null
    ? undefined
    : groupedActivity(detail.activity).find(
        (entry): entry is Conversation => entry._tag === 'Conversation' && !entry.resolved,
      )

const quoted = (body: string) => {
  const text = body.replaceAll(/\s+/gu, ' ').trim()

  return `“${
    text.length > quoteLength
      ? `${text
          .slice(0, quoteLength)
          .replace(/\p{Cs}$/u, '')
          .trimEnd()}…`
      : text
  }”`
}

const conversationNote = ({ path, line, preview }: Conversation) => {
  const place = placeLabel({ path: fileName(path), line })

  return preview === '' ? place : `${place} · ${quoted(preview)}`
}

const reviewed = (scope: VerdictScope): Verdict => {
  const { detail, linked } = scope
  const asking = detail?.reviewers.filter(({ state }) => state === 'ChangesRequested').length ?? 0
  const conversation = openConversation(detail)
  const { unresolved, review } = linked.pullRequest

  return {
    tone: 'Waiting',
    title:
      review === 'ChangesRequested'
        ? `${counted(Math.max(1, asking), 'review')} ${asking > 1 ? 'ask' : 'asks'} for changes`
        : counted(unresolved, 'unresolved comment'),
    note: conversation === undefined ? '' : conversationNote(conversation),
    steps: [
      ...agentStep(scope, 'Send to agent', 'Review'),
      ...(conversation
        ? [act('Reply', { _tag: 'Reply', conversation: conversation.id }, 'ghost')]
        : []),
    ],
  }
}

const draft = ({ linked, owned }: VerdictScope): Verdict => ({
  tone: 'Quiet',
  title: 'Draft',
  note: passedNote(linked.pullRequest),
  steps: owned ? [act('Ready for review', { _tag: 'Ready' })] : [],
})

const blocked = ({ linked }: VerdictScope, blocker: PullRequestLayer): Verdict => ({
  tone: 'Failed',
  title: 'Stack needs attention',
  note: `#${blocker.number} ${layerTrouble(blocker)}. #${linked.pullRequest.number} lands only after it.`,
  steps: [act(`Open #${blocker.number}`, { _tag: 'OpenBlocker', number: blocker.number })],
})

const behind = (scope: VerdictScope): Verdict => {
  const { base } = scope.linked.pullRequest
  const count = scope.detail?.behindBy ?? 0

  return {
    tone: 'Waiting',
    title: count === 0 ? `Behind ${base}` : `${counted(count, 'commit')} behind ${base}`,
    note: 'Checks ran on an older head',
    steps: agentStep(scope, 'Update branch', 'Update'),
  }
}

const running = (scope: VerdictScope): Verdict => {
  const { pullRequest } = scope.linked
  const waiting = checkCounts(pullRequest).running

  return {
    tone: 'Running',
    title: checksLabel(pullRequest),
    note: scope.detail?.autoMerge
      ? 'Merges once checks pass'
      : waiting === 0
        ? 'Checks of a layer below are running'
        : `${counted(waiting, 'check')} running`,
    steps: [],
  }
}

const awaitingReview = ({ linked }: VerdictScope): Verdict => ({
  tone: 'Waiting',
  title: 'Waiting for an approving review',
  note: passedNote(linked.pullRequest),
  steps: [act('Request review', { _tag: 'RequestReview' }, 'secondary')],
})

const quiet = (title: string, note = ''): Verdict => ({ tone: 'Quiet', title, note, steps: [] })

const queued = (position: number | null) =>
  quiet('In the merge queue', position === null ? '' : `Position ${position}`)

const ready = (scope: VerdictScope): Verdict => {
  const { linked, owned } = scope
  const { pullRequest } = linked
  const numbers = landingNumbers(pullRequest)

  const review =
    pullRequest.unresolved > 0 ? agentStep(scope, 'Send to agent', 'Review', 'secondary') : []

  const merge: ReadonlyArray<VerdictStep> =
    numbers.length > 1
      ? [
          act(`Merge stack · ${numbers.length}`, {
            _tag: 'MergeOnGitHub',
            url: pullRequest.url,
          }),
        ]
      : owned && mergeable(linked)
        ? [
            act(pullRequest.usesQueue ? 'Add to queue' : 'Merge', {
              _tag: 'Merge',
              queue: pullRequest.usesQueue,
            }),
          ]
        : []

  return {
    tone: 'Ready',
    title: null,
    note:
      numbers.length > 1
        ? `Lands ${listed(numbers)}`
        : `Lands in ${pullRequest.stack?.source === 'Native' ? pullRequest.stack.base : pullRequest.base}`,
    steps: [...review, ...merge],
  }
}

const blockersTitle = (pullRequest: PullRequest) => {
  const { merge, base, checks, review } = pullRequest

  const blockers = [
    merge === 'Conflict' && `Conflicts with ${base}`,
    checks === 'Failing' && checksLabel(pullRequest),
    review === 'ChangesRequested' && 'changes requested',
  ].filter((blocker) => blocker !== false)

  return blockers.length > 1 ? listed(blockers) : undefined
}

const leadingTrouble = (scope: VerdictScope): Verdict | undefined => {
  const { linked } = scope
  const { pullRequest } = linked

  if (linked.restack !== null) {
    return restack(scope)
  }

  if (pullRequest.merge === 'Conflict') {
    return conflicts(scope)
  }

  if (pullRequest.checks === 'Failing') {
    return failing(scope)
  }

  return pullRequest.review === 'ChangesRequested' ? reviewed(scope) : undefined
}

const troubled = (scope: VerdictScope): Verdict | undefined => {
  const lead = leadingTrouble(scope)

  return (
    lead && {
      ...lead,
      title:
        (scope.linked.restack === null ? blockersTitle(scope.linked.pullRequest) : undefined) ??
        lead.title,
    }
  )
}

const waiting = (scope: VerdictScope): Verdict | undefined => {
  const { pullRequest } = scope.linked
  const landing = mergeLanding(pullRequest)
  const some = (state: PullRequestLayer['merge']) => landing.some(({ merge }) => merge === state)

  if (landing.some(({ checks }) => checks === 'Pending')) {
    return running(scope)
  }

  if (landing.some(({ review }) => review === 'Required')) {
    return awaitingReview(scope)
  }

  if (!pullRequest.usesQueue && some('Blocked')) {
    return pullRequest.unresolved > 0 ? reviewed(scope) : quiet('Blocked by repository rules')
  }

  if (some('Unknown')) {
    return quiet('Checking mergeability')
  }

  return pullRequest.canMerge ? undefined : quiet('You cannot merge this pull request')
}

const openVerdict = (scope: VerdictScope): Verdict => {
  const { pullRequest } = scope.linked
  const trouble = troubled(scope)

  if (trouble !== undefined) {
    return trouble
  }

  if (pullRequest.state === 'Draft') {
    return draft(scope)
  }

  const blocker = blockingLayer(pullRequest)

  if (blocker !== undefined) {
    return blocked(scope, blocker)
  }

  if (pullRequest.queue !== null) {
    return queued(pullRequest.queue.position)
  }

  if (!pullRequest.usesQueue && mergeLanding(pullRequest).some(({ merge }) => merge === 'Behind')) {
    return behind(scope)
  }

  return waiting(scope) ?? ready(scope)
}

export const pullRequestVerdict = (scope: VerdictScope): Verdict => {
  const { pullRequest } = scope.linked
  const held = unreachable(scope)

  if (held !== undefined) {
    return held
  }

  if (scope.merging && activePullRequest(pullRequest)) {
    return quiet('Merging…')
  }

  if (pullRequest.state === 'Merged') {
    return merged(scope)
  }

  return pullRequest.state === 'Closed' ? closed(scope) : openVerdict(scope)
}
