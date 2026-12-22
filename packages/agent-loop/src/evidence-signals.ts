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
