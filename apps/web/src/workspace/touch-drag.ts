import { isElement } from './reference-drag.ts'

const draggableRow = '.thread-item > .thread-row[draggable="true"]'

const claimTouch = (event: TouchEvent) => {
  if (isElement(event.target) && event.target.closest(draggableRow) !== null) {
    event.stopPropagation()
  }
}

export const keepTouchDrag = (root: HTMLElement) =>
  root.addEventListener('touchstart', claimTouch, { capture: true, passive: true })
