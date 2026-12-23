import { Effect } from 'effect'

import { projectionIntervalMs } from './database-protocol.ts'
import type { ProjectionNotice, WorkerInbound } from './database-protocol.ts'

type Listener = { readonly projection: 'workspace' | 'tasks'; readonly notify: () => void }

export const makeProjectionMonitor = (intervalMs = projectionIntervalMs) => {
  const readers = new Map<Worker, () => boolean>()
  const listeners = new Set<Listener>()
  let active: Worker | undefined
  let fallback: ReturnType<typeof setInterval> | undefined

  const invalidate = () => {
    for (const listener of listeners) {
      listener.notify()
    }
  }

  const checkReader = () => {
    if (!active || readers.get(active)?.()) {
      invalidate()
    }
  }

  const select = () => {
    const next = listeners.size > 0 ? readers.keys().next().value : undefined

    if (next === active) {
      return
    }

    active?.postMessage({ _tag: 'Monitor', enabled: false } satisfies WorkerInbound)

    active = next

    active?.postMessage({ _tag: 'Monitor', enabled: true, intervalMs } satisfies WorkerInbound)
  }

  return {
    attach: (worker: Worker, busy: () => boolean) => {
      readers.set(worker, busy)

      select()

      return () => {
        readers.delete(worker)

        if (active === worker) {
          active = undefined

          select()

          invalidate()
        }
      }
    },
    changed: (worker: Worker, notice: ProjectionNotice) => {
      if (active !== worker) {
        return
      }

      for (const listener of listeners) {
        if (notice[listener.projection]) {
          listener.notify()
        }
      }
    },
    subscribe: (projection: Listener['projection'], notify: Listener['notify']) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = { projection, notify }

          if (listeners.size === 0) {
            fallback = setInterval(checkReader, intervalMs)
          }

          listeners.add(listener)

          select()

          return listener
        }),
        (listener) =>
          Effect.sync(() => {
            listeners.delete(listener)

            if (listeners.size === 0) {
              clearInterval(fallback)
            }

            select()
          }),
      ).pipe(Effect.asVoid),
  }
}
