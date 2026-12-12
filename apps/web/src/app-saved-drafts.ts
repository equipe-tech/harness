import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { editedDraft, pickedMention, ranCommand, steppedPromptHistory } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { withoutArchiveError } from './workspace/components/ThreadArchive.ts'
import { deletedThread } from './workspace/components/ThreadDeletion.ts'
import { draftSubmission } from './workspace/draft-submission.ts'
import { draftSaveDelay, SaveDraft, sameSavedDraft, savedDraft } from './workspace/saved-drafts.ts'
import type { SavedDraft } from './workspace/saved-drafts.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const storedDraft = (model: AppModel, thread: ThreadId) =>
  savedDraft(thread, model.drafts[thread] ?? blankDraft)

const withUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.includes(id) ? unsaved : [...unsaved, id]

const withoutUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.filter((thread) => thread !== id)

const autosave = (draft: SavedDraft) =>
  SaveDraft.make(draft).pipe(
    Command.match({ onSuccess: () => Component.noop, onFailure: () => Component.noop }),
  )

const removedDraft = (thread: ThreadId) => autosave(savedDraft(thread, blankDraft))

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

const submittedDraft = AppDef.update('SubmittedDraft', ($, { id, newInputId }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const thread = $.queries.thread
  const running = AsyncResult.isSuccess(thread) && thread.value.status === 'Running'
  const detail = AsyncResult.isSuccess(thread) && thread.value.id === id ? thread.value : undefined

  const submission = draftSubmission(draft, {
    id,
    inputId: newInputId,
    busy: running || $.model.settingsSaves[id]?.saving === true,
    stopping: stopBlocksRun($.model.stops[id] ?? idleStop, detail?.runId),
    thread: detail,
  })

  if (submission === undefined) {
    return $.model
  }

  const { inputId } = submission.input

  const sending = {
    ...draft,
    submission,
    sending: true,
    error: null,
    uploadErrors: [],
    continuedStop: submission.stopSequence,
  }

  const record = savedDraft(id, sending)
  const autosavePending = $.model.unsavedDrafts.includes(id)

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: sending }),
    unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
    stops: (stops) => (stops[id]?.error ? { ...stops, [id]: idleStop } : stops),
    archives: (archives) => withoutArchiveError(archives, id),
  }).run(
    SaveDraft.make(record).pipe(
      Command.match({
        onSuccess: () => AppMessage.SavedSubmission({ id, inputId }),
        onFailure: (reason) =>
          AppMessage.RejectedDraft({
            id,
            inputId,
            reason,
            restoreAutosave: autosavePending && record.message.text.trim() !== '',
          }),
      }),
    ),
  )
})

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
  SubmittedDraft: submittedDraft,
  SavedSubmission: AppDef.update('SavedSubmission', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    if (!draft?.sending || draft.submission?.input.inputId !== inputId) {
      return $.model
    }

    return $.run(
      SendThreadInput.make(draft.submission.input).pipe(
        Command.match({
          onSuccess: () => AppMessage.AcceptedDraft({ id, inputId }),
          onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
        }),
      ),
    )
  }),
  RejectedDraft: AppDef.update('RejectedDraft', ($, { id, inputId, reason, restoreAutosave }) => {
    const draft = $.model.drafts[id]

    return draft?.submission?.input.inputId === inputId
      ? $.evolve({
          drafts: (drafts) => ({
            ...drafts,
            [id]: { ...draft, sending: false, error: reason, continuedStop: null },
          }),
          unsavedDrafts: (unsaved) => (restoreAutosave ? withUnsaved(unsaved, id) : unsaved),
        })
      : $.model
  }),
  AcceptedDraft: AppDef.update('AcceptedDraft', ($, { id, inputId }) =>
    $.model.drafts[id]?.submission?.input.inputId === inputId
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
      ...$.model.unsavedDrafts.map((thread) => autosave(storedDraft($.model, thread))),
    ),
  ),
}
