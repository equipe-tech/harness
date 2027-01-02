const scrollSettle = 150
const handleHeight = 32
const copyBarHeight = 64

type SelectionActions = {
  readonly element: HTMLElement
  readonly actions: () => HTMLElement | null
  readonly touchable: (target: EventTarget | null) => boolean
  readonly selected: (releaseX: number | null, touchClearance: number) => void
  readonly dismissed: () => void
}

const isNode = (target: EventTarget | null): target is Node =>
  target !== null && 'nodeType' in target

const isMarkup = (target: EventTarget | null): target is Element =>
  target !== null && 'closest' in target

const scrollMovesSelection = (element: HTMLElement, scroller: Node) => {
  const selection = element.ownerDocument.getSelection()

  if (!selection || selection.isCollapsed) {
    return false
  }

  const range = selection.getRangeAt(0)
  const common = range.commonAncestorContainer

  if (!element.contains(common) || scroller.contains(common)) {
    return true
  }

  if (!range.intersectsNode(scroller)) {
    return false
  }

  const inside = range.cloneRange()

  if (!scroller.contains(range.startContainer)) {
    inside.setStart(scroller, 0)
  }

  if (!scroller.contains(range.endContainer)) {
    inside.setEnd(scroller, scroller.childNodes.length)
  }

  return inside.toString() !== ''
}

export const observeSelectionActions = (
  { element, actions, touchable, selected, dismissed: hidden }: SelectionActions,
  signal: AbortSignal,
) => {
  const document = element.ownerDocument
  const view = document.defaultView
  let pressed = false
  let gesture = false
  let dismissed = false
  let restorable = false
  let restoresOnFocus = false
  let releaseX: number | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let frame: number | undefined
  let touch = false
  let touchClearance = 0
  let clearanceBeforePress = 0
  let selectedDuringPress = false

  const inActions = (target: EventTarget | null) =>
    isNode(target) && actions()?.contains(target) === true

  const cancelPending = () => {
    clearTimeout(timer)

    if (frame !== undefined) {
      cancelAnimationFrame(frame)
    }

    timer = undefined

    frame = undefined
  }

  const cancel = () => {
    cancelPending()

    pressed = false

    gesture = false

    touchClearance = 0

    clearanceBeforePress = 0

    dismissed = true

    restorable = false

    restoresOnFocus = false
  }

  const dismiss = () => {
    cancel()

    hidden()
  }

  const schedule = (delay: number, x: number | null = null) => {
    restorable = true

    releaseX = x

    cancelPending()

    timer = setTimeout(() => {
      timer = undefined

      frame = requestAnimationFrame(() => {
        frame = undefined

        selected(x, touchClearance)
      })
    }, delay)
  }

  const onContextMenu = (event: PointerEvent) => {
    const handleReleased = touchClearance > 0

    dismiss()

    if (handleReleased || (event.pointerType === 'touch' && touchable(event.target))) {
      touchClearance = handleHeight

      dismissed = false

      schedule(0)
    }
  }

  const onPointerCancel = (event: PointerEvent) => {
    if (touchClearance === 0 || event.pointerType !== 'touch') {
      dismiss()
    }
  }

  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary) {
      return
    }

    if (inActions(event.target)) {
      cancel()

      return
    }

    const clearance = event.pointerType === 'touch' ? touchClearance : 0

    cancel()

    clearanceBeforePress = clearance

    pressed = event.button === 0

    hidden()
  }

  const onSelectionStart = (event: PointerEvent) => {
    if (
      !event.isPrimary ||
      (isMarkup(event.target) && event.target.closest('button, [role="button"]'))
    ) {
      return
    }

    gesture = event.button === 0 && !event.defaultPrevented

    dismissed = !gesture

    touch = event.pointerType === 'touch'

    selectedDuringPress = false
  }

  const onPointerUp = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) {
      return
    }

    pressed = false

    clearanceBeforePress = 0

    if (gesture && touch && selectedDuringPress && touchable(event.target)) {
      gesture = false

      touchClearance = copyBarHeight

      schedule(0)
    }
  }

  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) {
      return
    }

    pressed = false

    if (gesture) {
      gesture = false

      schedule(0, touch || event.detail >= 2 ? null : event.clientX)
    }
  }

  const onEscape = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) {
      return
    }

    if (actions()) {
      event.preventDefault()

      event.stopPropagation()
    }

    dismiss()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      onEscape(event)
    } else if (!inActions(event.target) && !pressed) {
      cancelPending()

      gesture = false

      touchClearance = 0

      dismissed = false
    }
  }

  const onFocusIn = (event: FocusEvent) => {
    if (inActions(event.target)) {
      cancel()
    } else if (!pressed && actions()) {
      dismiss()
    }
  }

  const onBlur = () => {
    const restores = (!dismissed && restorable) || actions() !== null

    dismiss()

    restoresOnFocus = restores
  }

  const onFocus = () => {
    if (restoresOnFocus) {
      restoresOnFocus = false

      dismissed = false

      schedule(0, releaseX)
    }
  }

  const onScroll = (event: Event) => {
    if (!isNode(event.target) || !scrollMovesSelection(element, event.target)) {
      return
    }

    cancelPending()

    releaseX = null

    if (!pressed) {
      if (!dismissed && restorable) {
        schedule(scrollSettle)
      } else {
        dismissed = true
      }
    }

    hidden()
  }

  const refresh = () => {
    if (inActions(document.activeElement)) {
      return
    }

    if (pressed || gesture) {
      hidden()
    } else if (!dismissed && timer === undefined && frame === undefined) {
      schedule(0)
    }
  }

  const resumesHandle = () => {
    if (clearanceBeforePress > 0 && document.getSelection()?.isCollapsed === false) {
      pressed = false

      gesture = false

      dismissed = false

      touchClearance = clearanceBeforePress

      clearanceBeforePress = 0
    }
  }

  const onSelectionChange = () => {
    resumesHandle()

    if (touchClearance > 0 && !dismissed && !inActions(document.activeElement)) {
      hidden()

      schedule(scrollSettle)

      return
    }

    selectedDuringPress ||= gesture

    refresh()
  }

  const capture = { capture: true, signal }

  document.addEventListener('pointerdown', onPointerDown, capture)

  element.addEventListener('pointerdown', onSelectionStart, { signal })

  view?.addEventListener('pointerup', onPointerUp, { signal })

  view?.addEventListener('mouseup', onMouseUp, { signal })

  view?.addEventListener('pointercancel', onPointerCancel, { signal })

  document.addEventListener('keydown', onKeyDown, capture)

  document.addEventListener('focusin', onFocusIn, { signal })

  document.addEventListener('selectionchange', onSelectionChange, { signal })

  element.addEventListener('contextmenu', onContextMenu, capture)

  element.addEventListener('scroll', onScroll, capture)

  view?.addEventListener('blur', onBlur, { signal })

  view?.addEventListener('focus', onFocus, { signal })

  signal.addEventListener('abort', cancel)

  return { cancel, refresh }
}
