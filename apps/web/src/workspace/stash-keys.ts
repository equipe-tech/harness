import { requestFieldFocus } from './composer-field.ts'

const rowSelector = '.stash-row'

const steps = new Map([
  ['ArrowDown', 1],
  ['ArrowUp', -1],
])

const isPlain = ({ shiftKey, altKey, ctrlKey, metaKey }: KeyboardEvent) =>
  !shiftKey && !altKey && !ctrlKey && !metaKey

const isHeldAction = ({ key }: KeyboardEvent) => key === 'Enter' || key === 'Backspace'

const ignoreHeldKey = (document: Document, key: string) => {
  const released = new AbortController()
  const { signal } = released

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== key) {
      return
    }

    if (event.type === 'keyup' || !event.repeat) {
      released.abort()

      return
    }

    event.preventDefault()

    event.stopPropagation()
  }

  document.addEventListener('keydown', onKey, { capture: true, signal })

  document.addEventListener('keyup', onKey, { capture: true, signal })

  document.defaultView?.addEventListener('blur', () => released.abort(), { signal })
}

export const focusNeighbor = (row: HTMLElement) => {
  if (row.contains(row.ownerDocument.activeElement)) {
    const neighbor = row.nextElementSibling ?? row.previousElementSibling

    neighbor?.querySelector<HTMLElement>(rowSelector)?.focus({ preventScroll: true })
  }
}

const steppedRow = (tray: HTMLElement, step: number) => {
  const rows = [...tray.querySelectorAll<HTMLElement>(rowSelector)]
  const active = tray.ownerDocument.activeElement
  const current = rows.findIndex((row) => row.closest('li')?.contains(active) === true)
  const from = current === -1 && step < 0 ? 0 : current

  return rows.at((from + step) % rows.length)
}

export const attachStashKeys = (tray: HTMLElement, left: () => void) => {
  const document = tray.ownerDocument
  const field = tray.closest('form')?.querySelector<HTMLElement>('message-field')
  const listening = new AbortController()
  const { signal } = listening

  const onKeyDown = (event: KeyboardEvent) => {
    const step = steps.get(event.key)

    if (step !== undefined && isPlain(event)) {
      event.preventDefault()

      steppedRow(tray, step)?.focus()
    } else if (isHeldAction(event) && !event.repeat) {
      ignoreHeldKey(document, event.key)
    }
  }

  const onOutside = (event: Event) => {
    if (!event.composedPath().includes(tray)) {
      left()
    }
  }

  tray.addEventListener('keydown', onKeyDown, { signal })

  document.addEventListener('pointerdown', onOutside, { capture: true, signal })

  document.addEventListener('focusin', onOutside, { capture: true, signal })

  const first = tray.querySelector<HTMLElement>(rowSelector) ?? tray

  first.focus({ preventScroll: true })

  return () => {
    listening.abort()

    const { activeElement } = document

    if (field && (activeElement === document.body || tray.contains(activeElement))) {
      requestFieldFocus(field)
    }
  }
}
