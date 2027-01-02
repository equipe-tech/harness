import type { DesktopNodeState } from '@harness/contracts/desktop-nodes'

import type { EnvironmentDirectory } from './workspace/environment-directory.ts'
import { isTrusted, localId } from './workspace/environments.ts'
import type { WatchedWorkspace } from './workspace/services/WorkspaceClient.ts'

type Entry = EnvironmentDirectory['entries'][number]

export const environmentRoster = (first: Entry) => {
  const entries = new Map([[first.id, first]])
  const removed = new Set<string>()
  const verified = new Set<string>()
  const live = new Set<string>()

  return {
    entries,
    serves: (id: string) => entries.has(id) && !removed.has(id),
    isRemoved: (id: string) => removed.has(id),
    remove: (id: string) => {
      removed.add(id)
    },
    restore: (id: string) => {
      removed.delete(id)
    },
    forget: (id: string) => {
      entries.delete(id)

      for (const marks of [removed, verified, live]) {
        marks.delete(id)
      }
    },
    observe: ({ id, state, reason }: DesktopNodeState) => {
      const entry = entries.get(id)

      if (!entry) {
        return false
      }

      const fresh = state === 'Online'

      if (fresh) {
        live.add(id)
      } else {
        live.delete(id)
      }

      const { reason: _, ...previous } = entry

      const next: Entry = {
        ...previous,
        state: fresh && entry.stale ? 'Reconnecting' : state,
        ...(reason && { reason }),
        stale: (!fresh && verified.has(id)) || entry.stale,
      }

      entries.set(id, isTrusted(next) ? next : { ...next, revoked: true })

      return true
    },
    confirm: (id: string, { threads, reconnecting }: typeof WatchedWorkspace.Type) => {
      const entry = entries.get(id)

      if (
        !entry ||
        (reconnecting && (entry.state !== 'Online' || entry.revoked)) ||
        (id !== localId && !live.has(id))
      ) {
        return 'Ignored'
      }

      verified.add(id)

      const state = reconnecting ? 'Reconnecting' : 'Online'
      const { reason: _reason, revoked, ...previous } = entry

      entries.set(id, { ...previous, state, threads, stale: Boolean(reconnecting) })

      return entry.state !== state || revoked ? 'Changed' : 'Kept'
    },
    directory: (
      owner: string,
      front: string,
      preparing: EnvironmentDirectory['preparing'],
    ): EnvironmentDirectory | null => {
      const shown = Array.from(entries.values()).filter(
        ({ id }) => id === owner || id === front || !removed.has(id),
      )

      return shown.length > 1 ? { active: owner, entries: shown, preparing } : null
    },
  }
}
