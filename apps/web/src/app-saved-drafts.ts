import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'
import { Command, Subscription } from 'effect/ui'

import {
  editedDraft,
  pickedMention,
  ranCommand,
  steppedPromptHistory,
  submittedDraft,
} from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { deletedThread } from './workspace/components/ThreadDeletion.ts'
import {
  draftSaveDelay,
  SaveDraft,
  sameSavedDraft,
  savedMessage,
} from './workspace/saved-drafts.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const storedDraft = (model: AppModel, thread: ThreadId) => {
  const { message, submitted } = model.drafts[thread] ?? blankDraft

  return {
    thread,
    message: savedMessage(message),
    ...(submitted !== null && { submitted }),
  }
}

const withUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.includes(id) ? unsaved : [...unsaved, id]

const withoutUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.filter((thread) => thread !== id)

const removedDraft = (thread: ThreadId) =>
  SaveDraft.make({ thread, message: savedMessage(blankDraft.message) }).pipe(Command.asNoop)

const changedDraft = (before: AppModel, id: ThreadId) =>
  AppDef.update(($) =>
    sameSavedDraft(storedDraft($.model, id), storedDraft(before, id))
      ? $.model
      : $.evolve({ unsavedDrafts: (unsaved) => withUnsaved(unsaved, id) }),
  )

export const draftSaveSubscription = ({ unsavedDrafts }: AppModel) =>
  unsavedDrafts.length > 0 &&
  Subscription.make(
    'draft-save',
    Stream.fromEffect(Effect.as(Effect.sleep(draftSaveDelay), AppMessage.ElapsedDraftSaveDelay())),
  )

export const savedDraftUpdates = {
  EditedDraft: AppDef.update('EditedDraft', ($, { id }) =>
    $.combine(editedDraft, changedDraft($.model, id)),
  ),
  PickedMention: AppDef.update('PickedMention', ($, { id }) =>
    $.combine(pickedMention, changedDraft($.model, id)),
  ),
  RanCommand: AppDef.update('RanCommand', ($, { id }) =>
    $.combine(ranCommand, changedDraft($.model, id)),
  ),
  SteppedPromptHistory: AppDef.update('SteppedPromptHistory', ($, { id }) =>
    $.combine(steppedPromptHistory, changedDraft($.model, id)),
  ),
  SubmittedDraft: AppDef.update('SubmittedDraft', ($, { id }) =>
    $.combine(submittedDraft, changedDraft($.model, id)),
  ),
  AcceptedDraft: AppDef.update('AcceptedDraft', ($, { id, inputId }) =>
    $.model.drafts[id]?.submitted?.inputId === inputId
      ? $.evolve({
          drafts: (drafts) => ({
            ...drafts,
            [id]: { ...blankDraft, continuedStop: drafts[id]?.continuedStop ?? null },
          }),
          unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
        }).run(removedDraft(id))
      : $.model,
  ),
  DeletedThread: AppDef.update('DeletedThread', ($, { id, worktree }) =>
    $.evolve({
      deletion: (prompt) => deletedThread(prompt, id, worktree),
      selected: (selected) => (selected === id ? null : selected),
      drafts: ({ [id]: _draft, ...drafts }) => drafts,
      unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
      archives: ({ [id]: _archive, ...archives }) => archives,
      archiveNotice: (notice) => (notice?.id === id ? null : notice),
    }).run(removedDraft(id)),
  ),
  ElapsedDraftSaveDelay: AppDef.update('ElapsedDraftSaveDelay', ($) =>
    $.evolve({ unsavedDrafts: [] }).run(
      ...$.model.unsavedDrafts.map((thread) =>
        SaveDraft.make(storedDraft($.model, thread)).pipe(Command.asNoop),
      ),
    ),
  ),
}
