import type { GitHubRemote } from '@harness/contracts/github-links'
import { activePullRequest, blockingLayer } from '@harness/contracts/pull-request'
import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestHold,
  PullRequestLayer,
  PullRequestStatus,
} from '@harness/contracts/pull-request'
import type { PullRequestDetail } from '@harness/contracts/pull-request-detail'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'

import type { IconName } from '#components/Icon'

import { counted, listed } from './count-label.ts'
import { fileName } from './file-mentions.ts'
import { actionLabel, elsewhere, mergeable, mergeLanding } from './pull-request-action.ts'
import type { AgentAction, PullRequestAction } from './pull-request-action.ts'
import { groupedActivity } from './pull-request-activity.ts'
import type { ActivityGroup } from './pull-request-activity.ts'
import { checksLabel, passedNote, pendingNote } from './pull-request-checks.ts'
import { holdText, restackLook, statusIcons, statusLook } from './pull-request-label.ts'
import type { Tone } from './pull-request-label.ts'
import { activityAge } from './thread-summary.ts'

export type Step =
  | PullRequestAction
  | { readonly _tag: 'Logs'; readonly url: string }
  | { readonly _tag: 'Reply'; readonly conversation: string }
  | { readonly _tag: 'Reopen' }
  | { readonly _tag: 'DeleteBranch' }
  | { readonly _tag: 'RequestReview' }
  | { readonly _tag: 'Retry' }
  | { readonly _tag: 'GitHub' }

export type VerdictStep = {
  readonly label: string
  readonly step: Step
  readonly look: 'primary' | 'secondary' | 'ghost'
}

export type Verdict = {
  readonly icon: IconName
  readonly tone: Tone
  readonly title: string | null
  readonly note: string
  readonly steps: ReadonlyArray<VerdictStep>
}

type Holding = {
  readonly title?: string | null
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

export const mergeStep = ({ steps }: Verdict) =>
  steps.find(({ step }) => step._tag === 'Merge' || step._tag === 'MergeOnGitHub')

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
  if (hold === null || hold.reserved) {
    return undefined
  }

  const { observedAt } = linked.pullRequest
  const signedOut = hold.reason === 'SignedOut' || hold.reason === 'MissingCli'

  return {
    icon: 'alert',
    tone: 'Quiet',
    title: hold.reason === 'RateLimited' ? 'GitHub rate limit reached' : 'Couldn’t reach GitHub',
    note:
      hold.reason === 'Offline'
        ? `Showing what loaded ${age(observedAt, now)}`
        : holdText(hold, observedAt, time),
    steps: [
      act('Retry', { _tag: 'Retry' }, 'secondary'),
      ...(signedOut || hold.reason === 'Offline'
        ? [act('Open Git & GitHub', { _tag: 'GitHub' }, 'ghost')]
        : []),
    ],
  }
}

const merged = ({ linked, owned, detail, now }: VerdictScope): Holding => {
  const { number, base, stack } = linked.pullRequest

  const landed = (stack?.layers.slice(0, stack.position - 1) ?? [])
    .filter(({ state }) => state === 'Merged')
    .map((layer) => `#${layer.number}`)

  return {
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

const closed = ({ detail, now }: VerdictScope): Holding => ({
  title: 'Closed without merging',
  note: detail?.ended
    ? `${detail.ended.by ?? 'Someone'} closed this ${age(detail.ended.at, now)}`
    : '',
  steps: detail?.canReopen ? [act('Reopen', { _tag: 'Reopen' }, 'secondary')] : [],
})

const restack = (scope: VerdictScope): Verdict => ({
  icon: 'branch',
  tone: restackLook.tone,
  title: restackLook.text,
  note:
    scope.linked.restack === 'BelowMerged'
      ? 'A layer below merged, and this branch still carries its commits.'
      : 'A layer below moved, and this branch still carries its old commits.',
  steps: agentStep(scope, 'Ask agent to restack', 'Restack'),
})

const conflicts = (scope: VerdictScope): Holding => ({
  title: `Conflicts with ${scope.linked.pullRequest.base}`,
  note: 'It cannot merge until they are resolved',
  steps: agentStep(scope, 'Ask agent to rebase', 'Conflicts'),
})

const failing = (scope: VerdictScope): Holding => {
  const { pullRequest } = scope.linked
  const runs = pullRequest.checkRuns.filter(({ state }) => state === 'Failing')
  const url = runs.find((run) => run.url !== null)?.url

  return {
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

const awaitingApproval = ({ linked: { pullRequest } }: VerdictScope): Holding => ({
  title: checksLabel(pullRequest),
  note: pullRequest.checkRuns
    .filter(({ state }) => state === 'Failing')
    .map(({ name }) => name)
    .join(', '),
  steps: [act('Approve on GitHub', { _tag: 'Logs', url: pullRequest.url })],
})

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

const reviewed = (scope: VerdictScope): Holding => {
  const conversation = openConversation(scope.detail)

  return {
    note: conversation === undefined ? '' : conversationNote(conversation),
    steps: [
      ...agentStep(scope, 'Send to agent', 'Review'),
      ...(conversation
        ? [act('Reply', { _tag: 'Reply', conversation: conversation.id }, 'ghost')]
        : []),
    ],
  }
}

const draft = ({ linked, owned }: VerdictScope): Holding => ({
  note: passedNote(linked.pullRequest),
  steps: owned ? [act('Ready for review', { _tag: 'Ready' })] : [],
})

const blocked = ({ linked }: VerdictScope): Holding => {
  const blocker = blockingLayer(linked.pullRequest)

  return blocker === undefined
    ? { note: '', steps: [] }
    : {
        note: `#${blocker.number} ${layerTrouble(blocker)}. #${linked.pullRequest.number} lands only after it.`,
        steps: [act(`Open #${blocker.number}`, { _tag: 'OpenBlocker', number: blocker.number })],
      }
}

const behind = (scope: VerdictScope): Holding => {
  const { base } = scope.linked.pullRequest
  const count = scope.detail?.behindBy ?? 0

  return {
    title: count === 0 ? `Behind ${base}` : `${counted(count, 'commit')} behind ${base}`,
    note: 'Checks ran on an older head',
    steps: agentStep(scope, 'Update branch', 'Update'),
  }
}

const running = ({ linked: { pullRequest }, detail }: VerdictScope): Holding => {
  const pending = pendingNote(pullRequest)

  const next = detail?.autoMerge
    ? 'Merges once checks pass'
    : (pending ?? 'Checks of a layer below are running')

  return {
    note: [pending !== undefined && checksLabel(pullRequest), next].filter(Boolean).join(' · '),
    steps: [],
  }
}

const awaitingReview = ({ linked }: VerdictScope): Holding => ({
  note: passedNote(linked.pullRequest),
  steps: [act('Request review', { _tag: 'RequestReview' }, 'secondary')],
})

const queued = ({ linked }: VerdictScope): Holding => {
  const position = linked.pullRequest.queue?.position ?? null

  return { note: position === null ? '' : `Position ${position}`, steps: [] }
}

const unexplained = (): Holding => ({ note: '', steps: [] })

const landing = (scope: VerdictScope): Holding => {
  const { linked, owned } = scope
  const { pullRequest } = linked
  const numbers = landingNumbers(pullRequest)

  const steps: ReadonlyArray<VerdictStep> =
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
    note:
      numbers.length > 1
        ? `Lands ${listed(numbers)}`
        : `Lands in ${pullRequest.stack?.source === 'Native' ? pullRequest.stack.base : pullRequest.base}`,
    steps,
  }
}

const ready = (scope: VerdictScope): Holding =>
  scope.linked.pullRequest.canMerge
    ? { title: null, ...landing(scope) }
    : { title: 'You cannot merge this pull request', note: '', steps: [] }

const besideReview = (
  scope: VerdictScope,
  held: PullRequestStatus['kind'],
): ReadonlyArray<VerdictStep> => {
  if (held === 'Draft') {
    return draft(scope).steps.map((step) => ({ ...step, look: 'secondary' }))
  }

  return held === 'Behind' && scope.linked.current
    ? behind(scope).steps.map((step) => ({ ...step, look: 'secondary' }))
    : []
}

const unresolved = (scope: VerdictScope): Holding => {
  const { pullRequest } = scope.linked
  const rest = pullRequestStatus({ ...pullRequest, unresolved: 0 })

  if (rest.kind !== 'Ready' || !pullRequest.canMerge) {
    const { note, steps } = reviewed(scope)

    return { note, steps: [...steps, ...besideReview(scope, rest.kind)] }
  }

  const { note, steps } = landing(scope)

  return { note, steps: [...agentStep(scope, 'Send to agent', 'Review', 'secondary'), ...steps] }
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

const holdings: Record<PullRequestStatus['kind'], (scope: VerdictScope) => Holding> = {
  Merged: merged,
  Closed: closed,
  Conflict: conflicts,
  ChecksFailing: failing,
  ChecksCancelled: failing,
  ApprovalNeeded: awaitingApproval,
  ChangesRequested: reviewed,
  Unresolved: unresolved,
  Draft: draft,
  BlockedBelow: blocked,
  Queued: queued,
  Behind: behind,
  ChecksRunning: running,
  ReviewRequired: awaitingReview,
  BlockedByRules: unexplained,
  CheckingMerge: unexplained,
  Ready: ready,
}

const statusVerdict = (scope: VerdictScope): Verdict => {
  const { pullRequest } = scope.linked
  const status = pullRequestStatus(pullRequest)
  const { tone, text } = statusLook(status)
  const { title = text, note, steps } = holdings[status.kind](scope)
  const several = activePullRequest(pullRequest) ? blockersTitle(pullRequest) : undefined

  return { icon: statusIcons[status.kind], tone, title: several ?? title, note, steps }
}

export const pullRequestVerdict = (scope: VerdictScope): Verdict => {
  const { pullRequest } = scope.linked
  const held = unreachable(scope)

  if (held !== undefined) {
    return held
  }

  if (!activePullRequest(pullRequest)) {
    return statusVerdict(scope)
  }

  if (scope.merging) {
    return { icon: 'pullRequestMerged', tone: 'Quiet', title: 'Merging…', note: '', steps: [] }
  }

  return scope.linked.restack === null ? statusVerdict(scope) : restack(scope)
}
