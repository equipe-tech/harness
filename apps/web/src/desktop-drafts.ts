import type { Renderer } from 'effect/ui'

import { AppMessage } from './app-state.ts'

export const desktopDrafts = () => {
  let pending: PromiseWithResolvers<boolean> | undefined

  const settled = ({ saved }: { readonly saved: boolean }) => {
    pending?.resolve(saved)

    pending = undefined
  }

  return {
    settled,
    listen: (root: Renderer.Root<unknown, typeof AppMessage.Type>, signal: AbortSignal) => {
      const unsubscribe = globalThis.harnessDesktop?.onFlushDrafts?.(() => {
        if (pending) {
          return pending.promise
        }

        const request = Promise.withResolvers<boolean>()

        pending = request

        root.send(AppMessage.RequestedDraftFlush())

        return request.promise
      })

      if (unsubscribe) {
        signal.addEventListener(
          'abort',
          () => {
            unsubscribe()

            settled({ saved: false })
          },
          { once: true },
        )
      }
    },
  }
}
