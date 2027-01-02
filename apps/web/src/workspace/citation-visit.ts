import { AssistantCitation } from '@harness/contracts/assistant-citation'
import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'

export const CitationVisit = Schema.Struct({
  citation: AssistantCitation,
  from: ThreadId,
  visit: Schema.Natural,
  missing: Schema.Boolean,
})

export type CitationVisit = typeof CitationVisit.Type

export const CitationVisits = Schema.Struct({
  count: Schema.Natural,
  pending: Schema.NullOr(CitationVisit),
})

export const noVisits = { count: 0, pending: null }

export const citationMessages = {
  FollowedCitation: { from: ThreadId, citation: AssistantCitation },
  SettledCitation: { visit: Schema.Natural },
}

export const visitIn = (thread: ThreadId, visit: CitationVisit | null) =>
  visit !== null && thread === (visit.missing ? visit.from : visit.citation.thread) ? visit : null
