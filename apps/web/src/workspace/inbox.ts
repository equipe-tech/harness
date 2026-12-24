import { Schema } from 'effect'

export const InboxFilter = Schema.Literals(['All', 'Waiting', 'Failed', 'Done'])

export type InboxFilter = typeof InboxFilter.Type

const AttentionStep = Schema.Literals(['Previous', 'Next', 'Waiting', 'Unread'])

export type AttentionStep = typeof AttentionStep.Type

export const inboxMessages = {
  FilteredInbox: { filter: InboxFilter },
  SteppedAttention: { step: AttentionStep },
}

export const inboxFields = { inboxFilter: InboxFilter }

export const initialInbox = { inboxFilter: 'All' } as const

export const attentionShortcuts = [
  { step: 'Previous', key: 'ArrowUp', label: 'Previous in queue' },
  { step: 'Next', key: 'ArrowDown', label: 'Next in queue' },
  { step: 'Waiting', key: 'ArrowLeft', label: 'Next waiting' },
  { step: 'Unread', key: 'ArrowRight', label: 'Next unread' },
] as const
