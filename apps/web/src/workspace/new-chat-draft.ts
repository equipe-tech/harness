import { Checkout, CreateThread } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Schema, Struct } from 'effect'

import { attachmentDraftFields } from './attachment-draft.ts'
import { withoutFileChips } from './file-mentions.ts'
import { emptyMessage, MessageDraft } from './message-draft.ts'
import { ModelSettings } from './model-settings.ts'

export const WorktreeName = Schema.requiredKey(Checkout.cases.NewWorktree.fields.name)

const { branch, repository } = Checkout.cases.BranchWorktree.fields

const ExistingBranch = Schema.NullOr(Schema.Struct({ branch, repository })).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(null)),
)

export const newChatTarget = {
  project: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Schema.String),
  newWorktree: Schema.Boolean,
  fromRemote: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  branchName: Schema.NullOr(WorktreeName),
  worktree: Schema.NullOr(Schema.String),
  existingBranch: ExistingBranch,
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
  fromRemote: false,
  branchName: null,
  worktree: null,
  existingBranch: null,
}

type BranchTarget = NonNullable<(typeof ExistingBranch)['Type']> & { readonly project: string }

export const branchChatDraft = (
  draft: NewChatDraft | null,
  { project, ...existingBranch }: BranchTarget,
): NewChatDraft => {
  const kept = draft ?? blankNewChatDraft
  const moved = kept.project !== project || !Equal.equals(kept.existingBranch, existingBranch)

  return {
    ...kept,
    ...(moved && { message: withoutFileChips(kept.message) }),
    project,
    base: null,
    branchName: null,
    worktree: null,
    existingBranch,
  }
}

const draftKeys = Struct.keys(NewChatDraft.fields)

const hasContent = (model: NewChatDraft) => model.message.text !== '' || model.images.length > 0

const hasDraft = (model: NewChatDraft) => hasContent(model) || model.existingBranch !== null

export const holdsOnlyBranch = (draft: NewChatDraft | null) =>
  draft !== null && draft.existingBranch !== null && !hasContent(draft)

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
