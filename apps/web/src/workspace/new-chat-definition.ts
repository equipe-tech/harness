import { InputId, ThreadId } from '@harness/contracts/ids'
import { CreateThread, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { CheckoutDefaults } from '../settings/checkout-defaults.ts'
import { ModelPreferences } from '../settings/model-preferences.ts'
import { NewChatDraft } from './new-chat-draft.ts'
import { newChatQueries } from './new-chat-queries.ts'
import { chosenProject, NewChatMessage, NewChatModel } from './new-chat-state.ts'
import { StartingChat } from './starting-chat.ts'
import { PendingMessage } from './thread-draft.ts'

export const NewChatEvents = UiSchema.TaggedEnum({
  PreparedRepository: { repository: Schema.String },
  Submitted: {
    inputId: InputId,
    request: Schema.optionalKey(CreateThread),
    starting: StartingChat,
    recover: Schema.optionalKey(Schema.Boolean),
  },
  ChangedDestination: {},
  FailedSubmission: { inputId: InputId, reason: WorkspaceError.fields.reason },
  ChangedDraft: { draft: Schema.NullOr(NewChatDraft) },
  Created: { id: ThreadId, pending: PendingMessage },
})

export const NewChatDef = Html.component({
  name: 'NewChat',
  slots: ['header', 'environment', 'recovery'],
  props: Schema.Struct({
    project: Schema.NullOr(Schema.String),
    remote: Schema.optionalKey(Schema.Boolean),
    offline: Schema.optionalKey(Schema.Boolean),
    draft: Schema.optionalKey(Schema.NullOr(NewChatDraft)),
    saveFailed: Schema.optionalKey(Schema.Boolean),
    error: Schema.optionalKey(Schema.NullOr(WorkspaceError.fields.reason)),
    models: ModelPreferences,
    skillsInSlashMenu: Schema.Boolean,
    checkoutDefaults: CheckoutDefaults,
    leaving: Schema.optionalKey(Schema.Array(ThreadId)),
    threads: Schema.optionalKey(Schema.Array(ThreadSummary)),
  }),
  model: NewChatModel,
  message: NewChatMessage,
  events: NewChatEvents,
  queries: newChatQueries,
})

const reader = NewChatDef.update(($) => $.model)

export type NewChatUpdate = Parameters<typeof reader>[0]

export const shownProject = ($: NewChatUpdate) =>
  AsyncResult.isSuccess($.queries.newChat)
    ? chosenProject($.queries.newChat.value, $.model, $.props.project)
    : $.model.project
