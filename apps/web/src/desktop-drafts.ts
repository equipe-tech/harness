import type { Renderer } from 'effect/ui'

import { AppMessage } from './app-state.ts'

type Editor = Renderer.Root<unknown, typeof AppMessage.Type>

export const desktopDrafts = () => {
  const editors = new Set<Editor>()
  const pending = new Map<Editor, PromiseWithResolvers<boolean>>()

  const save = (editor: Editor) => {
    const active = pending.get(editor)

    if (active) {
      return active.promise
    }

    const request = Promise.withResolvers<boolean>()

    pending.set(editor, request)

    editor.send(AppMessage.RequestedDraftFlush())

    return request.promise
  }

  const flush = async () => (await Promise.all(Array.from(editors, save))).every(Boolean)

  return {
    save,
    settled: (editor: Editor, saved: boolean) => {
      pending.get(editor)?.resolve(saved)

      pending.delete(editor)
    },
    register: (editor: Editor) => {
      editors.add(editor)
    },
    unregister: (editor: Editor) => {
      editors.delete(editor)
    },
    listen: (signal: AbortSignal) => {
      const unsubscribe = globalThis.harnessDesktop?.onFlushDrafts?.(flush)

      signal.addEventListener(
        'abort',
        () => {
          unsubscribe?.()

          for (const request of pending.values()) {
            request.resolve(false)
          }

          pending.clear()
        },
        { once: true },
      )
    },
  }
}
