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

export const newChatTarget = {
  project: Schema.NullOr(Schema.String),
  group: Schema.optionalKey(Schema.NonEmptyString),
  base: Schema.NullOr(Schema.String),
  newWorktree: Schema.Boolean,
  fromRemote: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  prefersRemote: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  checkoutPicked: Schema.optionalKey(Schema.Boolean),
  branchName: Schema.NullOr(WorktreeName),
  worktree: Schema.NullOr(Schema.String),
  existingBranch: ExistingBranch,
}

export const NewChatDraft = Schema.Struct({
  ...newChatTarget,
  message: MessageDraft,
  images: attachmentDraftFields.images,
  submitted: Schema.NullOr(CreateThread),
  restored: Schema.optionalKey(Schema.Boolean),
  settings: Schema.NullOr(ModelSettings),
})

export type NewChatDraft = typeof NewChatDraft.Type

export const DraftSave = Schema.Literals(['Saved', 'Dirty', 'Saving', 'Failed'])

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

type BranchTarget = NonNullable<(typeof ExistingBranch)['Type']> & { readonly project: string }

export const branchChatDraft = (
  draft: NewChatDraft | null,
  { project, ...existingBranch }: BranchTarget,
  defaults: CheckoutDefaults,
): NewChatDraft => {
  const kept = draft ?? startedDraft(defaults)
  const moved = kept.project !== project
  const switched = moved || !Equal.equals(kept.existingBranch, existingBranch)

  return {
    ...kept,
    ...(switched && { message: movedMessage(kept.message, moved) }),
    project,
    base: null,
    branchName: null,
    worktree: null,
    existingBranch,
  }
}

const choices = ({ submitted: _submitted, restored: _restored, ...draft }: NewChatDraft) => draft

export const keepsStart = (before: NewChatDraft | null, after: NewChatDraft | null) =>
  before === null ||
  (after !== null &&
    (after.submitted?.remoteProject !== undefined || Equal.equals(choices(before), choices(after))))

const draftKeys = Struct.keys(NewChatDraft.fields)

export const submittedStart = (request: CreateThread) => ({
  submitted: request,
  ...(request.remoteProject && {
    settings: Struct.pick(request, ['model', 'thinking', 'speed']),
  }),
})

const hasContent = (model: NewChatDraft) =>
  model.message.text !== '' ||
  model.images.length > 0 ||
  (model.restored === true && model.submitted !== null)

export const editedStart = <A extends NewChatDraft>(before: A, after: A) => {
  if (!before.submitted?.remoteProject || after.submitted !== before.submitted) {
    return after
  }

  if (
    before.project === after.project &&
    Equal.equals(before.message, after.message) &&
    Equal.equals(before.images, after.images) &&
    Equal.equals(before.settings, after.settings)
  ) {
    return after
  }

  const { restored: _, ...draft } = after

  return { ...draft, submitted: null }
}

export const hasGroupChoices = (model: NewChatDraft) =>
  model.group !== undefined &&
  (model.settings !== null ||
    model.base !== null ||
    model.branchName !== null ||
    model.worktree !== null ||
    (model.checkoutPicked ?? (model.fromRemote || !model.newWorktree)))

const hasDraft = (model: NewChatDraft) =>
  hasContent(model) || model.existingBranch !== null || hasGroupChoices(model)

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
