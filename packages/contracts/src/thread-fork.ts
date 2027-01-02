import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { sideChatRpcs } from './side-chat.ts'
import { ThreadSequence } from './thread-event.ts'
import { ThreadTitle } from './thread-organization.ts'
import { TimelineEntry } from './thread-timeline.ts'
import { WorkspaceError } from './workspace-error.ts'

export const ForkedResponse = Schema.Struct({ thread: ThreadId, sequence: ThreadSequence })

export type ForkedResponse = typeof ForkedResponse.Type

export const ForkThread = Schema.Struct({
  id: ThreadId.check(Schema.isMaxLength(100)),
  thread: ThreadId,
  title: ThreadTitle,
  response: Schema.optionalKey(ForkedResponse),
})

export type ForkThread = typeof ForkThread.Type

export const InheritedFrom = Schema.Struct({
  thread: ThreadId,
  forked: Schema.optionalKey(Schema.Literal(true)),
})

export const InheritedConversation = Schema.Array(
  Schema.Struct({
    ...InheritedFrom.fields,
    earlier: Schema.optionalKey(Schema.Literal(true)),
    timeline: Schema.Array(TimelineEntry),
  }),
)

export type InheritedConversation = typeof InheritedConversation.Type

export const inheritingThreadRpcs = [
  ...sideChatRpcs,
  Rpc.make('ForkThread', { payload: ForkThread, success: ThreadId, error: WorkspaceError }),
  Rpc.make('GetInheritedConversation', {
    payload: { id: ThreadId },
    success: InheritedConversation,
    error: WorkspaceError,
  }),
] as const
