import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'
import { Command, Subscription } from 'effect/ui'

import { editedDraft, pickedMention, ranCommand } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { deletedThread } from './workspace/components/ThreadDeletion.ts'
import {
  draftSaveDelay,
  SaveDraft,
  sameSavedMessage,
  savedMessage,
} from './workspace/saved-drafts.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const draftMessage = (model: AppModel, id: ThreadId) =>
  savedMessage((model.drafts[id] ?? blankDraft).message)

const withUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.includes(id) ? unsaved : [...unsaved, id]

const changedDraft = (before: AppModel, id: ThreadId) =>
  AppDef.update(($) =>
    sameSavedMessage(draftMessage($.model, id), draftMessage(before, id))
      ? $.model
      : $.evolve({ unsavedDrafts: (unsaved) => withUnsaved(unsaved, id) }),
  )

const acceptedDraft = AppDef.update('AcceptedDraft', ($, { id, inputId }) =>
  $.evolve({
    drafts: (drafts) =>
      drafts[id]?.submitted?.inputId === inputId ? { ...drafts, [id]: blankDraft } : drafts,
  }),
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
  AcceptedDraft: AppDef.update('AcceptedDraft', ($, { id }) =>
    $.combine(acceptedDraft, changedDraft($.model, id)),
  ),
  DeletedThread: AppDef.update('DeletedThread', ($, { id, worktree }) =>
    $.evolve({
      deletion: (prompt) => deletedThread(prompt, id, worktree),
      selected: (selected) => (selected === id ? null : selected),
      drafts: ({ [id]: _draft, ...drafts }) => drafts,
      unsavedDrafts: (unsaved) => withUnsaved(unsaved, id),
      archives: ({ [id]: _archive, ...archives }) => archives,
    }),
  ),
  ElapsedDraftSaveDelay: AppDef.update('ElapsedDraftSaveDelay', ($) =>
    $.evolve({ unsavedDrafts: [] }).run(
      ...$.model.unsavedDrafts.map((thread) =>
        SaveDraft.make({ thread, message: draftMessage($.model, thread) }).pipe(Command.asNoop),
      ),
    ),
  ),
}
