import type {
  ObserverOutcome,
  ObserverReport,
  ObserverSpend,
  SuggestionReview,
} from '@harness/contracts/observer-report'

import { usageAmount, usagePercent } from '../settings/usage-totals.ts'
import { counted } from './count-label.ts'

const sum = ({ input, output, cacheRead, cacheWrite }: ObserverSpend['tokens']) =>
  input + output + cacheRead + cacheWrite

type Amount = { readonly tokens: number; readonly cost: number | undefined }

const amount = ({ tokens, cost, partialCost }: ObserverSpend): Amount => ({
  tokens: sum(tokens),
  cost: cost === undefined || partialCost ? undefined : sum(cost),
})

const together = (left: Amount, right: Amount): Amount => ({
  tokens: left.tokens + right.tokens,
  cost: left.cost === undefined || right.cost === undefined ? undefined : left.cost + right.cost,
})

const costText = (cost: number) => (cost > 0 && cost < 0.01 ? '<$0.01' : usageAmount(cost, 'Cost'))

const tokenText = (tokens: number) => `${usageAmount(tokens, 'Tokens')} tokens`

export const spentText = ({ tokens, cost }: Amount) =>
  cost === undefined ? tokenText(tokens) : costText(cost)

const shareText = (value: number, whole: number) => usagePercent(whole > 0 ? value / whole : 0)

const reviewLabels: ReadonlyArray<readonly [SuggestionReview, string]> = [
  ['Edited', 'edited'],
  ['Dismissed', 'dismissed'],
  ['Unanswered', 'unanswered'],
]

const answered = new Set<ObserverOutcome>(['Suggested', 'Nothing', 'Rejected'])

const freeOf = (spend: ObserverSpend): Amount =>
  spend.responses === 0 ? { tokens: 0, cost: 0 } : amount(spend)

const comparison = (added: Amount, total: Amount) => {
  const tokens = shareText(added.tokens, total.tokens)

  return added.cost !== undefined && total.cost
    ? {
        share: shareText(added.cost, total.cost),
        spent: `${costText(added.cost)} of ${costText(total.cost)}`,
        tokenShare: tokens,
      }
    : {
        share: tokens,
        spent: `${usageAmount(added.tokens, 'Tokens')} of ${tokenText(total.tokens)}`,
        tokenShare: undefined,
      }
}

const reviewCounts = ({ outcomes, unmeasured }: ObserverReport) => {
  const count = (matches: (outcome: ObserverOutcome) => boolean) =>
    outcomes.reduce((all, entry) => (matches(entry.outcome) ? all + entry.count : all), 0)

  const failed = count((outcome) => outcome === 'Failed')

  return {
    reviews: count((outcome) => answered.has(outcome)) + failed,
    skipped: count((outcome) => outcome !== 'Failed' && !answered.has(outcome)),
    suggested: count((outcome) => outcome === 'Suggested'),
    failed,
    unmeasured,
  }
}

const approvals = ({ reviews }: ObserverReport, { tokens, cost }: Amount) => {
  const count = (name: SuggestionReview) =>
    reviews.find(({ review }) => review === name)?.count ?? 0

  const approved = count('Approved') + count('Edited')

  return {
    approved,
    answers: reviewLabels.flatMap(([name, label]) =>
      count(name) > 0 ? [`${count(name)} ${label}`] : [],
    ),
    perDecision:
      approved === 0
        ? undefined
        : {
            tokens: Math.round(tokens / approved),
            cost: cost === undefined ? undefined : cost / approved,
          },
  }
}

export const decisionUsage = (report: ObserverReport) => {
  if (report.since === null) {
    return undefined
  }

  const observer = freeOf(report.observer)
  const guidance = freeOf(report.guidance)

  return {
    since: report.since,
    observer,
    guidance,
    ...comparison(together(observer, guidance), amount(report.total)),
    ...reviewCounts(report),
    ...approvals(report, observer),
  }
}

export type DecisionUsage = NonNullable<ReturnType<typeof decisionUsage>>

export const reviewText = ({ reviews, failed, skipped, unmeasured }: DecisionUsage) =>
  [
    counted(reviews, 'review'),
    failed > 0 && `${failed} failed`,
    skipped > 0 && `${skipped} skipped`,
    unmeasured > 0 && `${unmeasured} without a token count`,
  ]
    .filter(Boolean)
    .join(' · ')
