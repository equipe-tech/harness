export const leavesRow = 'leaves-row'

const moveFocus = (root: HTMLElement, { target }: Event) => {
  const button = root.ownerDocument.activeElement

  if (button === null || button !== target || !button.matches(`.${leavesRow}:focus-visible`)) {
    return
  }

  const rows = [...root.querySelectorAll<HTMLElement>('.thread-item > .thread-row')]
  const at = rows.findIndex((row) => row.parentElement?.contains(button))
  const near = rows[at + 1] ?? rows[at - 1] ?? root.querySelector<HTMLElement>('.sidebar button')

  near?.focus()
}

export const keepRowFocus = (root: HTMLElement) =>
  root.addEventListener('click', (event) => moveFocus(root, event))
