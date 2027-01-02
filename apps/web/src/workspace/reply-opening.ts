import { splitsPair } from '@harness/contracts/assistant-citation'
import { responseOpeningLength } from '@harness/contracts/replied-response'

import { readReply } from './citation-selection.ts'
import { citationSelector } from './citation-selector.ts'

export const responseOpening = (source: Element | undefined, fallback: string) => {
  const rendered = source ? readReply(source).text : ''
  const text = rendered.trim() === '' ? fallback : rendered
  const start = text.length - text.trimStart().length
  const end = Math.min(text.trimEnd().length, start + responseOpeningLength)

  return citationSelector(text, start, splitsPair(text, end) ? end - 1 : end)
}
