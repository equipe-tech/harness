import { ThreadId } from '@harness/contracts/ids'

import type { ArchiveChange } from './components/ThreadArchive.ts'
import type { ThreadChange } from './thread-changes.ts'

type Changes = {
  readonly threadChanges: ReadonlyArray<ThreadChange>
  readonly archives: Readonly<Record<string, ArchiveChange>>
}

let latest: (Changes & { readonly leaving: ReadonlyArray<ThreadId> }) | undefined

export const leavingThreads = ({ threadChanges, archives }: Changes) => {
  if (latest?.threadChanges === threadChanges && latest.archives === archives) {
    return latest.leaving
  }

  const leaving = [
    ...threadChanges.flatMap(({ id, edit }) => (edit._tag === 'Delete' ? [id] : [])),
    ...Object.entries(archives).flatMap(([id, { target }]) =>
      target === 'Archived' ? [ThreadId.make(id)] : [],
    ),
  ]

  latest = { threadChanges, archives, leaving }

  return leaving
}
