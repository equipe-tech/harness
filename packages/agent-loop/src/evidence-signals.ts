import type { SummaryExcerpt } from '@harness/contracts/thread-event'
import { Function } from 'effect'

export const signalBits = { decision: 1, correction: 2, rationale: 4 }

const decision =
  /\b(?:decid(?:ed|imos|i|ido)|decision|chose|chosen|we agreed|we will use|escolhemos|ficou definido|vamos usar|decis[aã]o|optamos)\b/iu

const correction =
  /\b(?:correction|correcting|actually(?=,)|instead of|disregard|supersedes|i changed my mind|corre[cç][aã]o|corrigindo|na verdade(?=,)|em vez de|desconsidere|mudei de ideia)\b/iu

const reason =
  /\b(?:because|rationale|reason|due to|porque|motivo|por causa de|justificativa|para evitar)\b/iu

export const evidenceSignals = (text: string) => {
  const bounded = text.length > 8192 ? text.slice(0, 6144) + '\n' + text.slice(-2048) : text

  return (
    (decision.test(bounded) ? signalBits.decision : 0) |
    (correction.test(bounded) ? signalBits.correction : 0) |
    (reason.test(bounded) ? signalBits.rationale : 0)
  )
}

const explicit =
  /^(?:correction|corre[cç][aã]o|corrigindo|disregard|desconsidere|mudei de ideia|i changed my mind)\b/iu

export const excerptPriority = Function.memoize((excerpt: SummaryExcerpt) => {
  if (excerpt.category !== 'Request') {
    return 0
  }

  if (explicit.test(excerpt.text)) {
    return 3
  }

  const signals = evidenceSignals(excerpt.text)

  if (signals & signalBits.decision) {
    return 2
  }

  return signals & signalBits.rationale ? 1 : 0
})

export const displacedRequest = (
  items: ReadonlyArray<SummaryExcerpt>,
  preferred: ReadonlyMap<SummaryExcerpt, SummaryExcerpt>,
) => {
  const candidates = items.slice(1).filter((item) => !preferred.has(item))
  const recent = new Set(candidates.filter(excerptPriority).slice(-5))

  return candidates.find((item) => !recent.has(item)) ?? candidates[0]
}
