import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'

export const OpenedMessage = Schema.Struct({
  thread: ThreadId,
  sequence: Schema.Natural,
  query: Schema.String,
})

export type OpenedMessage = typeof OpenedMessage.Type

export const openedMessageMessages = {
  PickedMessage: OpenedMessage.fields,
  ShowedMessage: {},
}

export const openedIn = (
  opened: OpenedMessage | null,
  { id, incomplete }: { readonly id: ThreadId; readonly incomplete?: boolean },
) => (incomplete || opened?.thread !== id ? null : opened)
