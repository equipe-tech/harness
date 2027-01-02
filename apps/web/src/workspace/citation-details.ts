import {
  fileCitationLabel,
  fileCitationRange,
  terminalCitationLabel,
  terminalCitationRange,
} from '@harness/contracts/source-citation'

import type { SourceTarget } from './citation-chips.ts'
import { toolbarPlace } from './selection-placement.ts'

const detailsOf = (target: SourceTarget) =>
  target._tag === 'FileCitation'
    ? {
        label: fileCitationLabel(target.citation),
        name: target.citation.path,
        range: fileCitationRange(target.citation),
        comment: target.citation.comment,
      }
    : {
        label: terminalCitationLabel(target.citation),
        name: target.citation.name,
        range: terminalCitationRange(target.citation),
        comment: undefined,
      }

const textElement = (document: Document, tag: 'span' | 'p' | 'pre', name: string, text: string) => {
  const element = document.createElement(tag)

  element.className = name

  element.textContent = text

  return element
}

const placeDetails = (popup: HTMLElement, anchor: Element) => {
  const { clientWidth, clientHeight } = popup.ownerDocument.documentElement
  const selection = anchor.getBoundingClientRect()

  const { left, top } = toolbarPlace(
    {
      bounds: { left: 0, top: 0, right: clientWidth, bottom: clientHeight },
      selection,
      anchorLeft: selection.left,
      releaseX: null,
      touchClearance: 0,
    },
    popup.getBoundingClientRect(),
  )

  popup.style.left = `${left}px`

  popup.style.top = `${top}px`
}

export const showCitationDetails = (anchor: HTMLElement, target: SourceTarget) => {
  const { ownerDocument: document } = anchor
  const { label, name, range, comment } = detailsOf(target)
  const popup = document.createElement('div')
  const header = document.createElement('div')
  const text = textElement(document, 'pre', 'citation-details-text', target.citation.text)
  const listening = new AbortController()
  const { signal } = listening

  popup.className = 'menu citation-details'

  popup.popover = 'auto'

  popup.setAttribute('role', 'dialog')

  popup.setAttribute('aria-label', label)

  header.className = 'citation-details-header'

  header.append(
    textElement(document, 'span', 'truncate', name),
    textElement(document, 'span', 'citation-details-range', range),
  )

  text.tabIndex = 0

  text.setAttribute('aria-label', 'Cited text')

  popup.append(
    header,
    ...(comment === undefined
      ? []
      : [textElement(document, 'p', 'citation-details-comment', comment)]),
    text,
  )

  popup.addEventListener(
    'keydown',
    (event) => {
      event.stopPropagation()

      if (event.key === 'Escape') {
        event.preventDefault()

        popup.hidePopover()
      }
    },
    { signal },
  )

  popup.addEventListener(
    'toggle',
    (event) => {
      if (event.newState === 'closed') {
        listening.abort()

        popup.remove()
      }
    },
    { signal },
  )

  document.defaultView?.addEventListener('resize', () => popup.hidePopover(), { signal })

  document.body.append(popup)

  popup.showPopover()

  placeDetails(popup, anchor)

  text.focus({ preventScroll: true })
}
