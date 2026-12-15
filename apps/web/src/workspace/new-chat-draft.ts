import { Checkout, CreateThread } from '@harness/contracts/workspace-rpc'
import { Schema, Struct } from 'effect'

import { attachmentDraftFields } from './attachment-draft.ts'
import { emptyMessage, MessageDraft } from './message-draft.ts'
import { ModelSettings } from './model-settings.ts'

export const WorktreeName = Schema.requiredKey(Checkout.cases.NewWorktree.fields.name)

export const newChatTarget = {
  project: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Schema.String),
  newWorktree: Schema.Boolean,
  branchName: Schema.NullOr(WorktreeName),
  worktree: Schema.NullOr(Schema.String),
}

export const NewChatDraft = Schema.Struct({
  ...newChatTarget,
  message: MessageDraft,
  images: attachmentDraftFields.images,
  submitted: Schema.NullOr(CreateThread),
  settings: Schema.NullOr(ModelSettings),
})

export type NewChatDraft = typeof NewChatDraft.Type

export const blankNewChatDraft: NewChatDraft = {
  message: emptyMessage,
  images: [],
  submitted: null,
  settings: null,
  project: null,
  base: null,
  newWorktree: true,
  branchName: null,
  worktree: null,
}

const draftKeys = Struct.keys(NewChatDraft.fields)

const hasDraft = (model: NewChatDraft) => model.message.text !== '' || model.images.length > 0

type Composer = NewChatDraft & { readonly sending: boolean }

export const changedNewChatDraft = (before: Composer, after: Composer) => {
  if (before.sending || after.sending) {
    return !after.sending && hasDraft(after)
  }

  return (
    (hasDraft(before) || hasDraft(after)) && draftKeys.some((key) => before[key] !== after[key])
  )
}

export const newChatDraft = (
  model: NewChatDraft,
  project: string | undefined | null,
): NewChatDraft | null =>
  hasDraft(model) ? { ...Struct.pick(model, draftKeys), project: project ?? model.project } : null
