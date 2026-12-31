import { ThreadId } from '@harness/contracts/ids'
import { Checkout, CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Schema, Struct } from 'effect'

import type { CheckoutDefaults } from '../settings/checkout-defaults.ts'
import { attachmentDraftFields } from './attachment-draft.ts'
import {
  emptyMessage,
  MessageDraft,
  withoutFileChips,
  withoutProjectChips,
} from './message-draft.ts'
import { ModelSettings } from './model-settings.ts'

export const WorktreeName = Schema.requiredKey(Checkout.cases.NewWorktree.fields.name)

const { branch, repository } = Checkout.cases.BranchWorktree.fields

const ExistingBranch = Schema.NullOr(Schema.Struct({ branch, repository })).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(null)),
)

const CaptainBinding = Schema.Struct({ replaces: Schema.optionalKey(ThreadId) })

export type CaptainBinding = typeof CaptainBinding.Type

export const newChatTarget = {
  project: Schema.NullOr(Schema.String),
  group: Schema.optionalKey(Schema.NonEmptyString),
  captain: Schema.NullOr(CaptainBinding).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  base: Schema.NullOr(Schema.String),
  newWorktree: Schema.Boolean,
  fromRemote: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  prefersRemote: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  checkoutPicked: Schema.optionalKey(Schema.Boolean),
  branchName: Schema.NullOr(WorktreeName),
  worktree: Schema.NullOr(Schema.String),
  existingBranch: ExistingBranch,
}

export const SubmittedChat = Schema.Struct({
  ...CreateThread.fields,
  replaces: Schema.optionalKey(ThreadId),
})

export type SubmittedChat = typeof SubmittedChat.Type

const editedFields = {
  ...newChatTarget,
  message: MessageDraft,
  images: attachmentDraftFields.images,
  submitted: Schema.NullOr(SubmittedChat),
  settings: Schema.NullOr(ModelSettings),
}

export const NewChatDraft = Schema.Struct({
  ...editedFields,
  failure: Schema.optionalKey(WorkspaceError.fields.reason),
})

export type NewChatDraft = typeof NewChatDraft.Type

export const DraftSave = Schema.Literals(['Saved', 'Dirty', 'Saving', 'Failed'])

export const Appointment = Schema.Struct({
  draft: NewChatDraft,
  revision: Schema.Natural,
  save: DraftSave,
})

export const GroupDraft = Schema.Struct({
  draft: Schema.NullOr(NewChatDraft),
  revision: Schema.Natural,
  save: Schema.Union([DraftSave, Schema.Literals(['Discarding', 'DiscardFailed', 'NewerKept'])]),
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export const groupDraftKey = (project: string, group: string) => JSON.stringify([project, group])

export const restoredGroupDrafts = (drafts: ReadonlyArray<NewChatDraft>) => {
  const restored: Record<string, typeof GroupDraft.Type> = {}

  for (const draft of drafts) {
    if (draft.project && draft.group) {
      restored[groupDraftKey(draft.project, draft.group)] = {
        draft,
        revision: 0,
        save: 'Saved',
        error: null,
      }
    }
  }

  return restored
}

export const blankNewChatDraft: NewChatDraft = {
  message: emptyMessage,
  images: [],
  submitted: null,
  settings: null,
  project: null,
  captain: null,
  base: null,
  newWorktree: true,
  fromRemote: false,
  prefersRemote: false,
  branchName: null,
  worktree: null,
  existingBranch: null,
}

export const startedDraft = ({ newWorktree, fromRemote }: CheckoutDefaults): NewChatDraft => ({
  ...blankNewChatDraft,
  newWorktree,
  prefersRemote: fromRemote,
  checkoutPicked: false,
})

export const movedMessage = (message: MessageDraft, otherProject: boolean) =>
  otherProject ? withoutProjectChips(message) : withoutFileChips(message)

const unpickedCheckout = { base: null, branchName: null, worktree: null, existingBranch: null }

export const captainMode = (draft: NewChatDraft, captain: CaptainBinding | null) => ({
  ...unpickedCheckout,
  captain,
  ...((draft.captain === null) !== (captain === null) && {
    submitted: null,
    message: withoutFileChips(draft.message),
  }),
})

export const captainChatDraft = (
  draft: NewChatDraft | null,
  project: string,
  captain: CaptainBinding,
  defaults: CheckoutDefaults,
): NewChatDraft => {
  const kept = Struct.omit(draft ?? startedDraft(defaults), ['group'])
  const moved = kept.project !== project

  return {
    ...kept,
    project,
    ...captainMode(kept, captain),
    ...(moved && { message: movedMessage(kept.message, true) }),
  }
}

type BranchTarget = NonNullable<(typeof ExistingBranch)['Type']> & { readonly project: string }

export const branchChatDraft = (
  draft: NewChatDraft | null,
  { project, ...existingBranch }: BranchTarget,
  defaults: CheckoutDefaults,
): NewChatDraft => {
  const current = draft ?? startedDraft(defaults)
  const kept = { ...current, ...captainMode(current, null) }
  const moved = kept.project !== project
  const switched = moved || !Equal.equals(current.existingBranch, existingBranch)

  return {
    ...kept,
    ...(switched && { message: movedMessage(kept.message, moved) }),
    project,
    existingBranch,
  }
}

const draftKeys = Struct.keys(editedFields)

const hasContent = (model: NewChatDraft) => model.message.text !== '' || model.images.length > 0

export const hasGroupChoices = (model: NewChatDraft) =>
  model.group !== undefined &&
  (model.settings !== null ||
    model.base !== null ||
    model.branchName !== null ||
    model.worktree !== null ||
    (model.checkoutPicked ?? (model.fromRemote || !model.newWorktree)))

const hasTarget = ({ existingBranch, captain }: NewChatDraft) =>
  existingBranch !== null || captain !== null

const hasDraft = (model: NewChatDraft) =>
  hasContent(model) || hasTarget(model) || hasGroupChoices(model)

export const holdsOnlyTarget = (draft: NewChatDraft | null) =>
  draft !== null && hasTarget(draft) && !hasContent(draft)

export const editorIsFree = (draft: NewChatDraft | null) => draft === null || holdsOnlyTarget(draft)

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
