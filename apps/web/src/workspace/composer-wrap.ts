const wrappedRow = 'data-wrapped'

const spansLines = (field: HTMLElement) =>
  field.scrollHeight > 1.5 * Number.parseFloat(getComputedStyle(field).lineHeight)

const layOutRow = (row: HTMLElement, field: HTMLElement) => {
  if (row.hasAttribute(wrappedRow) && spansLines(field)) {
    return
  }

  row.removeAttribute(wrappedRow)

  row.toggleAttribute(wrappedRow, spansLines(field))
}

export const attachComposerWrap = (field: HTMLElement) => {
  const row = field.parentElement

  if (row === null || typeof ResizeObserver === 'undefined') {
    return () => undefined
  }

  const layOut = () => layOutRow(row, field)
  const edits = new MutationObserver(layOut)
  const resizes = new ResizeObserver(layOut)

  edits.observe(field, { childList: true, characterData: true, subtree: true })

  resizes.observe(row)

  for (const control of row.children) {
    if (control !== field) {
      resizes.observe(control)
    }
  }

  layOut()

  return () => {
    edits.disconnect()

    resizes.disconnect()
  }
}
