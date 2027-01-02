type Pointer = { readonly pointerId: number; readonly pointerType: string }

type Move = Pointer & { readonly buttons: number }

const keepsCapture = (surface: Element, press: Pointer, move: Pointer, signal: AbortSignal) => {
  if (surface.hasPointerCapture(move.pointerId) || !surface.hasPointerCapture(press.pointerId)) {
    return
  }

  surface.setPointerCapture(move.pointerId)

  const released = new AbortController()

  for (const end of ['pointerup', 'pointercancel'] as const) {
    surface.ownerDocument.addEventListener(
      end,
      ({ pointerId }) => {
        if (pointerId === press.pointerId) {
          released.abort()

          if (surface.hasPointerCapture(move.pointerId)) {
            surface.releasePointerCapture(move.pointerId)
          }
        }
      },
      { capture: true, signal: AbortSignal.any([signal, released.signal]) },
    )
  }
}

export const pressMoves = (surface: Element, signal: AbortSignal) => {
  const pressedPens = new Set<number>()
  const document = surface.ownerDocument

  document.addEventListener(
    'pointerdown',
    ({ pointerId, pointerType }) => {
      if (pointerType === 'pen') {
        pressedPens.add(pointerId)
      }
    },
    { capture: true, signal },
  )

  for (const end of ['pointerup', 'pointercancel'] as const) {
    document.addEventListener(end, ({ pointerId }) => pressedPens.delete(pointerId), {
      capture: true,
      signal,
    })
  }

  return (press: Pointer, move: Move) => {
    if (move.pointerId === press.pointerId) {
      return true
    }

    const emulated =
      press.pointerType === 'mouse' &&
      move.pointerType === 'pen' &&
      move.buttons % 2 === 1 &&
      !pressedPens.has(move.pointerId)

    if (emulated) {
      keepsCapture(surface, press, move, signal)
    }

    return emulated
  }
}
