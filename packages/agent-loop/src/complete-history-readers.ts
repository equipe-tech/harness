import type { ThreadId } from '@harness/contracts/ids'

export const makeCompleteHistoryReaders = (idleMillis: number) => {
  const watched = new Set<ThreadId>()
  const recent = new Map<ThreadId, number>()

  return {
    watch: (id: ThreadId) => {
      watched.add(id)
    },
    unwatch: (id: ThreadId) => {
      watched.delete(id)
    },
    read: (id: ThreadId, now: number) => {
      recent.delete(id)

      recent.set(id, now)
    },
    expire: (now: number) => {
      for (const [id, usedAt] of recent) {
        if (now - usedAt < idleMillis) {
          break
        }

        recent.delete(id)
      }
    },
    viewedAt: (id: ThreadId) => (watched.has(id) ? recent.get(id) : undefined),
    has: (id: ThreadId) => watched.has(id) || recent.has(id),
  }
}
