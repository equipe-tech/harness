import type { FocusCaret } from './chip-field-options.ts'

export type FocusSpot = 'Hidden' | 'Composer' | 'Arrival' | 'Free' | 'Control' | 'Field' | 'Overlay'

export type KeyPress = {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly isComposing: boolean
  readonly defaultPrevented: boolean
}

type FocusTarget = {
  readonly autofocus: boolean
  readonly openOnlyIfFree?: boolean
  readonly readOnly: boolean
  readonly owns: boolean
  readonly claims: boolean
}

const touchFirst = '(pointer: coarse), (hover: none)'

const openOverlays = 'dialog[open], [aria-modal="true"]:not([inert])'

const overlays = [
  'dialog',
  '[popover]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="listbox"]',
].join(', ')

const fields = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

const tabStops = '[tabindex]:not([tabindex^="-"])'

const controls = [
  'button',
  'a[href]',
  'summary',
  'label',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="slider"]',
  '[role="combobox"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="spinbutton"]',
  '[role="treeitem"]',
].join(', ')

const oneCharacter = /^.$/su

const typesText = ({ key, ctrlKey, metaKey, altKey }: KeyPress) =>
  oneCharacter.test(key) && !ctrlKey && !metaKey && !altKey

const pastes = ({ key, ctrlKey, metaKey, altKey }: KeyPress) =>
  key.toLowerCase() === 'v' && ctrlKey !== metaKey && !altKey

export const redirectsKey = (press: KeyPress, spot: FocusSpot) =>
  (spot === 'Free' || spot === 'Arrival') &&
  !press.defaultPrevented &&
  !press.isComposing &&
  (typesText(press) || pastes(press))

export const takesFocusOnOpen = (spot: FocusSpot, onlyIfFree = false) =>
  onlyIfFree
    ? spot === 'Free'
    : spot !== 'Hidden' && spot !== 'Arrival' && spot !== 'Field' && spot !== 'Overlay'

export const takesFocusOnReturn = (spot: FocusSpot, selecting: boolean) =>
  !selecting && (spot === 'Free' || spot === 'Control')

export const placeOf = (element: Element): FocusSpot => {
  if (element.matches('[data-arrival]')) {
    return 'Arrival'
  }

  if (element.closest(overlays) !== null) {
    return 'Overlay'
  }

  if (element.closest(fields) !== null) {
    return 'Field'
  }

  if (element.closest(controls) !== null) {
    return 'Control'
  }

  return element.matches(tabStops) ? 'Field' : 'Free'
}

const focusSpot = (composer: HTMLElement): FocusSpot => {
  const document = composer.ownerDocument
  const element = document.activeElement

  if (!composer.checkVisibility({ visibilityProperty: true })) {
    return 'Hidden'
  }

  if (element !== null && composer.contains(element)) {
    return 'Composer'
  }

  if (document.querySelector(openOverlays) !== null) {
    return 'Overlay'
  }

  return element === null ? 'Free' : placeOf(element)
}

export const attachComposerFocus = (
  node: HTMLElement,
  initial: FocusTarget,
  focus: (caret: FocusCaret) => void,
) => {
  const document = node.ownerDocument
  const view = document.defaultView
  let target = initial

  const wanted = () =>
    target.autofocus && target.owns && view?.matchMedia(touchFirst).matches === false

  const selecting = () => (document.getSelection()?.toString() ?? '') !== ''

  const claimed = () => {
    if (focusSpot(node) !== 'Hidden' && document.querySelector(openOverlays) === null) {
      focus('End')
    }
  }

  const opened = () => {
    if (target.claims) {
      claimed()
    } else if (wanted() && takesFocusOnOpen(focusSpot(node), target.openOnlyIfFree)) {
      focus('End')
    }
  }

  const onWindowFocus = (event: FocusEvent) => {
    if (event.target === view && wanted() && takesFocusOnReturn(focusSpot(node), selecting())) {
      focus('Kept')
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      target.autofocus &&
      target.owns &&
      !target.readOnly &&
      redirectsKey(event, focusSpot(node))
    ) {
      focus('End')
    }
  }

  const listening = new AbortController()
  const { signal } = listening

  view?.addEventListener('focus', onWindowFocus, { signal })

  document.addEventListener('keydown', onKeyDown, { signal })

  opened()

  return {
    receive: (next: FocusTarget) => {
      const reopened = (next.autofocus && !target.autofocus) || (next.claims && !target.claims)

      target = next

      if (reopened) {
        opened()
      }
    },
    detach: () => listening.abort(),
  }
}
