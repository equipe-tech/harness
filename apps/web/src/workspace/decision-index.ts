import type {
  DecisionProposal,
  ProjectDecision,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import { isWakeTurn } from './reply-sections.ts'
import { isFinalAnswer, isMessage, turnsOf } from './turns.ts'

const isFallbackAnchor = (entry: TimelineEntry) =>
  entry._tag === 'RunContinued' ||
  entry._tag === 'Answer' ||
  (entry._tag === 'Message' && entry.role !== 'Assistant')

const agentAnchors = Function.memoize((timeline: ReadonlyArray<TimelineEntry>) => {
  const { lead, turns } = turnsOf(
    timeline.filter((entry) => !(isMessage(entry) && entry.queued === true)),
  )

  const anchors: Array<{ readonly start: number; readonly anchor: number | undefined }> = []
  let reply: number | undefined

  for (const turn of [lead, ...turns].toReversed()) {
    const [first] = turn

    if (first !== undefined) {
      reply ??= turn.findLast(isFinalAnswer)?.sequence

      anchors.push({
        start: first.sequence,
        anchor: reply ?? turn.find(isFallbackAnchor)?.sequence,
      })
    }

    if (!isWakeTurn(turn)) {
      reply = undefined
    }
  }

  return anchors.reverse()
})

const agentAnchor = (timeline: ReadonlyArray<TimelineEntry>, sequence: number) => {
  const anchors = agentAnchors(timeline)
  let low = 0
  let high = anchors.length

  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const start = anchors[middle]?.start ?? Number.POSITIVE_INFINITY

    if (start <= sequence) {
      low = middle + 1
    } else {
      high = middle
    }
  }

  return anchors[low - 1]?.anchor
}

const anchoredDecisions = Function.memoize((timeline: ReadonlyArray<TimelineEntry>) =>
  Function.memoize((decisions: ReadonlyArray<ProjectDecision>) =>
    Map.groupBy(decisions, ({ author, source }) =>
      author === 'Agent' && source ? agentAnchor(timeline, source.sequence) : source?.sequence,
    ),
  ),
)

const inlineDecisions =
  (local: ReadonlyArray<ProjectDecision>) =>
  ({ timeline, sequence }: Pick<ThreadDetail, 'timeline' | 'sequence'>) => {
    const known = local.filter(({ source }) => source && source.sequence <= sequence)

    return anchoredDecisions(timeline)(known.length === local.length ? local : known)
  }

export const decisionIndex = Function.memoize(
  ({ decisions, proposal, thread }: ProjectDecisions) => {
    const suggestion = proposal?.source.thread === thread ? proposal : null
    const local = decisions.filter(({ source }) => source?.thread === thread)

    return {
      suggestion,
      standing: decisions.filter(({ retired }) => !retired),
      retired: decisions.filter(({ retired }) => retired),
      numbered: new Map(decisions.map((decision) => [decision.number, decision])),
      successors: new Map(decisions.map((decision) => [decision.replaces, decision])),
      inline: inlineDecisions(local),
    }
  },
)

type Item = DecisionProposal | ProjectDecision

export const approval = ({ operation, target }: DecisionProposal) =>
  operation === 'Add' ? 'Approve' : `${operation} D${target}`

const originLabels = { Agent: 'Drafted by the agent', User: 'Based on user input' }

export const decisionProvenance = (author: ProjectDecision['author']) =>
  author === undefined ? undefined : originLabels[author]

const priorNumber = (item: Item) => ('operation' in item ? item.target : item.replaces)

export const decisionAlternative = (item: Item, view: ProjectDecisions) => {
  const prior = priorNumber(item)

  if (prior === null) {
    return item.instead && `instead of ${item.instead}`
  }

  const old = decisionIndex(view).numbered.get(prior)

  if ('operation' in item && item.operation === 'Retire') {
    return old && item.choice !== old.choice ? `D${prior}: ${old.choice}` : null
  }

  const instead = item.instead ?? old?.choice

  return instead && `instead of ${instead}`
}

export const decisionStatus = (item: Item, view: ProjectDecisions) => {
  if ('operation' in item) {
    return item.operation === 'Add' ? 'Suggested' : `Suggested · ${approval(item)}`
  }

  if (item.retired) {
    const next = decisionIndex(view).successors.get(item.number)

    return next ? `Changed · Now D${next.number}` : 'Retired'
  }

  return item.replaces === null ? null : `Replaces D${item.replaces}`
}
