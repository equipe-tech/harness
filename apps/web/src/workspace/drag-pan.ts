const dragThreshold = 4

export const dragToPan = (stage: HTMLElement, signal: AbortSignal) => {
  let held: { readonly pointer: number; x: number; y: number; dragged: boolean } | undefined
  let suppressClick = false

  const overflows = () =>
    stage.scrollWidth > stage.clientWidth || stage.scrollHeight > stage.clientHeight

  const release = () => {
    suppressClick = held?.dragged === true

    held = undefined

    stage.removeAttribute('data-dragging')
  }

  stage.addEventListener(
    'pointerdown',
    ({ pointerId, pointerType, button, clientX, clientY }) => {
      suppressClick = false

      if (
        pointerType === 'mouse' &&
        button === 0 &&
        overflows() &&
        stage.querySelector('video') === null
      ) {
        held = { pointer: pointerId, x: clientX, y: clientY, dragged: false }
      }
    },
    { signal },
  )

  stage.addEventListener(
    'pointermove',
    ({ pointerId, buttons, clientX, clientY }) => {
      if (held?.pointer !== pointerId) {
        return
      }

      if (buttons % 2 === 0) {
        release()

        return
      }

      const x = clientX - held.x
      const y = clientY - held.y

      if (!held.dragged && Math.hypot(x, y) < dragThreshold) {
        return
      }

      if (!held.dragged) {
        held.dragged = true

        stage.setPointerCapture(pointerId)

        stage.toggleAttribute('data-dragging', true)
      }

      stage.scrollLeft -= x

      stage.scrollTop -= y

      held.x = clientX
      held.y = clientY
    },
    { signal },
  )

  for (const event of ['pointerup', 'pointercancel'] as const) {
    stage.addEventListener(event, release, { signal })
  }

  stage.addEventListener(
    'pointerleave',
    () => {
      if (held?.dragged === false) {
        release()
      }
    },
    { signal },
  )

  stage.addEventListener(
    'click',
    (event) => {
      if (suppressClick) {
        suppressClick = false

        event.preventDefault()

        event.stopImmediatePropagation()
      }
    },
    { capture: true, signal },
  )

  stage.addEventListener('dragstart', (event) => event.preventDefault(), { signal })
}
