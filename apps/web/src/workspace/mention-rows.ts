import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Equal } from 'effect'

import { selectableThread } from './sidebar-selection.ts'

type Rows = ReadonlyArray<ThreadSummary>

type Listing = { readonly listed: Rows; readonly rows: Rows }

let latest: Listing = { listed: [], rows: [] }

const sameIdentity = (before: ThreadSummary | undefined, thread: ThreadSummary) =>
  before === thread ||
  (before?.id === thread.id &&
    before.title === thread.title &&
    before.project === thread.project &&
    Equal.equals(before.group, thread.group))

export const mentionRows = (listed: Rows): Rows => {
  if (latest.listed === listed) {
    return latest.rows
  }

  const rows = listed.filter(selectableThread)
  const kept = latest.rows

  const unchanged =
    rows.length === kept.length && rows.every((thread, index) => sameIdentity(kept[index], thread))

  latest = { listed, rows: unchanged ? kept : rows }

  return latest.rows
}
