import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { CitationVisit } from './citation-visit.ts'
import type { conversationPages } from './conversation-pages.ts'

type Pages = Pick<ReturnType<typeof conversationPages>, 'history' | 'latest'>

export const citationPlace = (
  thread: ThreadDetail & { readonly incomplete?: boolean },
  { history, latest }: Pages,
  visit: CitationVisit | null,
) => {
  if (visit === null || thread.incomplete) {
    return { place: 'Loading' as const, fold: null }
  }

  const { reply } = visit.citation
  const rows = [...history.items, ...latest.items].flatMap((page) => page.rows)

  const shown = rows.some(
    (row) => row._tag === 'Message' && row.role === 'Assistant' && row.sequence === reply,
  )

  const known = thread.timeline.some(
    (entry) => entry._tag === 'Message' && entry.role === 'Assistant' && entry.sequence === reply,
  )

  if (visit.missing || !known) {
    return { place: 'Missing' as const, fold: null }
  }

  const fold = rows.find(
    (row) => row._tag === 'RunFold' && row.sequence <= reply && reply <= row.through,
  )

  if (!shown && fold !== undefined) {
    return { place: 'Folded' as const, fold: fold.sequence }
  }

  return { place: shown ? ('Shown' as const) : ('Missing' as const), fold: null }
}
