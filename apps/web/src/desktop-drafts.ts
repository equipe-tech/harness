import type { Renderer } from 'effect/ui'

import { AppMessage } from './app-state.ts'

type Editor = Renderer.Root<unknown, typeof AppMessage.Type>

export const desktopDrafts = () => {
  const editors = new Set<Editor>()
  const pending = new Set<Editor>()
  let request: PromiseWithResolvers<boolean> | undefined
  let ok = true

  const finish = (saved: boolean) => {
    request?.resolve(saved)

    request = undefined

    pending.clear()
  }

  const flush = () => {
    if (request) {
      return request.promise
    }

    const next = Promise.withResolvers<boolean>()

    request = next

    ok = true

    for (const editor of editors) {
      pending.add(editor)
    }

    for (const editor of editors) {
      editor.send(AppMessage.RequestedDraftFlush())
    }

    return next.promise
  }

  return {
    settled: (editor: Editor, saved: boolean) => {
      if (!pending.delete(editor)) {
        return
      }

      ok &&= saved

      if (pending.size === 0) {
        finish(ok)
      }
    },
    register: (editor: Editor) => {
      editors.add(editor)
    },
    listen: (signal: AbortSignal) => {
      const unsubscribe = globalThis.harnessDesktop?.onFlushDrafts?.(flush)

      signal.addEventListener(
        'abort',
        () => {
          unsubscribe?.()

          finish(false)
        },
        { once: true },
      )
    },
  }
}
