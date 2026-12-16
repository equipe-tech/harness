import { Effect } from 'effect'

import type { ProjectionNotice, WorkerInbound } from './database-protocol.ts'

type Listener = { readonly projection: 'workspace' | 'tasks'; readonly notify: () => void }

export const makeProjectionMonitor = () => {
  const readers = new Set<Worker>()
  const listeners = new Set<Listener>()
  let active: Worker | undefined

  const select = () => {
    const next = listeners.size > 0 ? readers.values().next().value : undefined

    if (next === active) {
      return
    }

    active?.postMessage({ _tag: 'Monitor', enabled: false } satisfies WorkerInbound)

    active = next

    active?.postMessage({ _tag: 'Monitor', enabled: true } satisfies WorkerInbound)
  }

  return {
    attach: (worker: Worker) => {
      readers.add(worker)

      select()

      return () => {
        readers.delete(worker)

        if (active === worker) {
          active = undefined

          select()

          for (const listener of listeners) {
            listener.notify()
          }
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

          listeners.add(listener)

          select()

          return listener
        }),
        (listener) =>
          Effect.sync(() => {
            listeners.delete(listener)

            select()
          }),
      ).pipe(Effect.asVoid),
  }
}
