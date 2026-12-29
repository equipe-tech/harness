const yielded = 'data-yielded'

const yieldSteps = ['', 'host', 'host project', 'host project detail']

const facts = ':is(.context-fact, .selector, .model-label)'

const readableWidth = 240

const readsWell = (label: HTMLElement) =>
  getComputedStyle(label).position === 'absolute' ||
  label.scrollWidth <= label.clientWidth ||
  label.clientWidth >= readableWidth

const fitContext = (strip: HTMLElement) => {
  if (strip.clientWidth === 0) {
    return
  }

  const labels = [...strip.querySelectorAll<HTMLElement>(`${facts} > .truncate`)]

  for (const step of yieldSteps) {
    strip.setAttribute(yielded, step)

    if (labels.every(readsWell)) {
      return
    }
  }
}

const shownFacts = (strip: HTMLElement) =>
  [...strip.querySelectorAll(facts)].map(({ textContent }) => textContent).join('\n')

export const attachContextFit = (strip: HTMLElement) => {
  if (typeof ResizeObserver === 'undefined') {
    return () => undefined
  }

  let fitted = shownFacts(strip)

  const edits = new MutationObserver(() => {
    const shown = shownFacts(strip)

    if (shown !== fitted) {
      fitted = shown

      fitContext(strip)
    }
  })

  const resizes = new ResizeObserver(() => fitContext(strip))

  edits.observe(strip, { childList: true, characterData: true, subtree: true })

  for (const box of [strip, ...strip.children]) {
    resizes.observe(box)
  }

  fitContext(strip)

  return () => {
    edits.disconnect()

    resizes.disconnect()
  }
}
