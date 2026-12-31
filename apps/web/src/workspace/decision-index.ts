import type {
  DecisionProposal,
  ProjectDecision,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import { Function } from 'effect'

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
      inline: Map.groupBy(local, ({ source }) => source?.sequence),
    }
  },
)

type Item = DecisionProposal | ProjectDecision

export const approval = ({ operation, target }: DecisionProposal) =>
  operation === 'Add' ? 'Approve' : `${operation} D${target}`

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

const standingSuccessor = (item: ProjectDecision, view: ProjectDecisions) => {
  const { successors } = decisionIndex(view)
  let current = item

  while (current.retired) {
    const next = successors.get(current.number)

    if (!next || next.number <= current.number) {
      return undefined
    }

    current = next
  }

  return current
}

export const decisionStatus = (item: Item, view: ProjectDecisions) => {
  if ('operation' in item) {
    return item.operation === 'Add' ? 'Suggested' : `Suggested · ${approval(item)}`
  }

  if (item.retired) {
    const next = standingSuccessor(item, view)

    return next ? `Changed · Now D${next.number}` : 'Retired'
  }

  return item.replaces === null ? null : `Replaces D${item.replaces}`
}
