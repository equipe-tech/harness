import type { ThreadId } from '@harness/contracts/ids'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

type Threads = ReadonlyArray<ThreadSummary>

export const raisedThread = (threads: Threads, id: ThreadId): Threads => {
  const row = threads.find((thread) => thread.id === id)

  return row === undefined ? threads : [row, ...threads.filter((thread) => thread !== row)]
}

export const placedThreads = (
  threads: Threads,
  ids: ReadonlySet<string>,
  anchor: ThreadId,
  side: PlacementSide,
): Threads => {
  const moved = threads.filter((thread) => ids.has(thread.id))
  const others = threads.filter((thread) => !ids.has(thread.id))
  const index = others.findIndex((thread) => thread.id === anchor)

  return index < 0 ? threads : others.toSpliced(side === 'Above' ? index : index + 1, 0, ...moved)
}
