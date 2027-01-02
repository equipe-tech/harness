import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'

export const streamingRow = 'streaming'

export const ThreadFindState = Schema.Struct({
  thread: ThreadId,
  request: Schema.Natural,
  searching: Schema.Boolean,
})

export const threadFindMessages = {
  RequestedThreadFind: { thread: ThreadId },
  ChangedThreadFind: { searching: Schema.Boolean },
  ClosedThreadFind: {},
}
