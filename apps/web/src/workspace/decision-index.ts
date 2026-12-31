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

const priorDecision = (item: Item, view: ProjectDecisions) => {
  const number = 'operation' in item ? item.target : item.replaces

  return number === null ? undefined : decisionIndex(view).numbered.get(number)
}

export const decisionAppliesWhen = (item: Item, view: ProjectDecisions) => {
  if ('operation' in item) {
    const old = priorDecision(item, view)

    if (old && (item.appliesWhen === undefined || item.operation === 'Retire')) {
      return old.appliesWhen
    }
  }

  return item.appliesWhen
}

export const decisionCondition = (item: Item, view?: ProjectDecisions | null) => {
  const condition = view ? decisionAppliesWhen(item, view) : item.appliesWhen

  if (condition) {
    return `Applies when: ${condition}`
  }

  return view && condition === null && priorDecision(item, view)?.appliesWhen
    ? 'No condition'
    : null
}

const sameChoiceAndNotes = (item: Item, old: ProjectDecision | undefined) =>
  old?.choice === item.choice && old.instead === item.instead && old.why === item.why

export const decisionAlternative = (item: Item, view: ProjectDecisions) => {
  const old = priorDecision(item, view)

  if ('operation' in item && item.operation === 'Retire') {
    return old && item.choice !== old.choice ? `D${old.number}: ${old.choice}` : null
  }

  if (sameChoiceAndNotes(item, old)) {
    return null
  }

  const instead = item.instead ?? old?.choice

  return instead && instead !== item.choice ? `instead of ${instead}` : null
}

const standingSuccessor = (item: ProjectDecision, view: ProjectDecisions) => {
  const { successors } = decisionIndex(view)
  let current = item

  while (current.retired) {
    const next = successors.get(current.number)

    if (!next) {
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
