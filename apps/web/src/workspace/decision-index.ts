import type {
  DecisionProposal,
  ProjectDecision,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import { isFinalAnswer, turnsOf } from './turns.ts'

const isFallbackAnchor = (entry: TimelineEntry) =>
  entry._tag === 'RunContinued' ||
  entry._tag === 'Answer' ||
  (entry._tag === 'Message' && entry.role !== 'Assistant')

const agentAnchors = Function.memoize((timeline: ReadonlyArray<TimelineEntry>) => {
  const { lead, turns } = turnsOf(timeline)

  return [lead, ...turns].flatMap((turn) => {
    const start = turn[0]?.sequence
    const entry = turn.findLast(isFinalAnswer) ?? turn.find(isFallbackAnchor)

    return start === undefined ? [] : [{ start, anchor: entry?.sequence }]
  })
})

const anchoredDecisions = (local: ReadonlyArray<ProjectDecision>) =>
  Function.memoize(({ timeline, sequence }: Pick<ThreadDetail, 'timeline' | 'sequence'>) =>
    Map.groupBy(
      local.filter(({ source }) => source && source.sequence <= sequence),
      ({ author, source }) =>
        author === 'Agent' && source
          ? agentAnchors(timeline).findLast(({ start }) => start <= source.sequence)?.anchor
          : source?.sequence,
    ),
  )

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
      inline: anchoredDecisions(local),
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
