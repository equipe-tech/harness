import type { AssistantCitation } from '@harness/contracts/assistant-citation'

import { reducedMotion } from '../settings/window-appearance.ts'
import { paintHighlight } from './citation-highlight.ts'
import { citedRange } from './citation-selection.ts'

const pulseLength = 650
const holdLength = 1575
const fadeLength = 450
const totalLength = 1.5 * pulseLength + holdLength + fadeLength
const highlightName = 'harness-citation'
const strength = '--citation-strength'

const at = (time: number) => time / totalLength

const steadyFrames = [
  { offset: 0, [strength]: 1 },
  { offset: at(totalLength - fadeLength), [strength]: 1 },
  { offset: 1, [strength]: 0 },
]

const pulseFrames = [
  { offset: 0, [strength]: 0 },
  { offset: at(pulseLength / 2), [strength]: 1 },
  { offset: at(pulseLength), [strength]: 0 },
  { offset: at(pulseLength * 1.5), [strength]: 1 },
  { offset: at(totalLength - fadeLength), [strength]: 1 },
  { offset: 1, [strength]: 0 },
]

export const pulseCitation = (
  source: HTMLElement,
  citation: AssistantCitation,
  signal: AbortSignal,
) => {
  const document = source.ownerDocument
  const range = citedRange(source, citation)
  let clear = range ? paintHighlight(document, highlightName, range) : undefined

  if (clear === undefined) {
    return
  }

  const observer = new MutationObserver(() => {
    const moved = citedRange(source, citation)

    clear?.()

    clear = moved ? paintHighlight(document, highlightName, moved) : undefined
  })

  observer.observe(source, { childList: true, characterData: true, subtree: true })

  source.toggleAttribute('data-citation-highlighted', true)

  const animation = source.animate(
    reducedMotion(document.documentElement) ? steadyFrames : pulseFrames,
    { duration: totalLength, easing: 'ease-in-out' },
  )

  const end = () => {
    observer.disconnect()

    clear?.()

    clear = undefined

    source.removeAttribute('data-citation-highlighted')
  }

  animation.addEventListener('finish', end)

  signal.addEventListener('abort', () => {
    animation.cancel()

    end()
  })
}
