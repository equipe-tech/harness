import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'

const keepPlace = (panel: HTMLElement) => {
  const { ownerDocument: page } = panel
  const listeners = new AbortController()
  const { signal } = listeners
  let focused: HTMLElement | undefined
  let lost: string | undefined
  let top = 0
  let away = false

  const shown = () => panel.querySelector<HTMLElement>('.board[data-state="Opened"]')

  const keepScroll = () => {
    const board = shown()

    if (board && away) {
      board.scrollTop = top
    }

    away = !board

    top = board?.scrollTop ?? top
  }

  const parkFocus = () => {
    if (!focused || focused.isConnected) {
      return
    }

    const place = focused.dataset['place']

    focused = undefined

    if (page.activeElement === page.body) {
      panel.focus({ preventScroll: true })

      lost = place
    }
  }

  const returnFocus = () => {
    if (lost === undefined || page.activeElement !== panel) {
      return
    }

    const target = panel.querySelector<HTMLElement>(`[data-place="${CSS.escape(lost)}"]`)

    if (target || shown()) {
      lost = undefined

      target?.focus({ preventScroll: true })
    }
  }

  const changes = new MutationObserver(() => {
    keepScroll()

    parkFocus()

    returnFocus()
  })

  panel.addEventListener(
    'focusin',
    () => {
      lost = undefined

      focused = panel.querySelector<HTMLElement>(':focus') ?? undefined
    },
    { signal },
  )

  panel.addEventListener(
    'focusout',
    () =>
      queueMicrotask(() => {
        if (focused?.isConnected && page.activeElement !== focused) {
          focused = undefined
        }
      }),
    { signal },
  )

  panel.addEventListener(
    'pointerdown',
    () => {
      lost = undefined
    },
    { signal },
  )

  panel.addEventListener(
    'scroll',
    () => {
      top = shown()?.scrollTop ?? top
    },
    { capture: true, signal },
  )

  changes.observe(panel, { childList: true, subtree: true })

  return () => {
    changes.disconnect()

    listeners.abort()
  }
}

export const KeepBoardPlace = Mount.make('KeepBoardPlace', {}, (panel: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => keepPlace(panel)),
    (release) => Effect.sync(release),
  ).pipe(Effect.as(Component.noop)),
)
