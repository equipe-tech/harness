import type { InputId, ThreadId } from '@harness/contracts/ids'
import type {
  SubmitThreadInput,
  ThreadDetail,
  WorktreeOutcome,
} from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, Hash, Record, Stream, Struct } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { chatThread } from './app-chat-thread.ts'
import { activeComposer, editedDraft, steppedPromptHistory } from './app-composer.ts'
import { AppDef, AppEvents } from './app-definition.ts'
import {
  deliveryTarget,
  outboxUpdates,
  rejectedSubmission,
  retryOutbox,
  sendInput,
  submissionOutbox,
} from './app-draft-outbox.ts'
import { newChatDraftUpdates, saveChatDrafts, settledNewChatSave } from './app-new-chat-drafts.ts'
import { erasedParticipantDraft, saveDirtyParticipants } from './app-participant-drafts.ts'
import { composerThread, openThread } from './app-sheet.ts'
import type { ThreadResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { clearedThreadChanges } from './app-thread-changes.ts'
import { withoutArchiveError, withoutNoticed } from './workspace/components/ThreadArchive.ts'
import { deletedThread } from './workspace/components/ThreadDeletion.ts'
import { draftSubmission, unchangedDraft } from './workspace/draft-submission.ts'
import { confirmedAgentDelivery } from './workspace/pull-request-state.ts'
import { blankRoomDraft } from './workspace/room-draft.ts'
import type { RoomDraft, RoomPanel } from './workspace/room-panel.ts'
import { idleStop, stopBlocksRun } from './workspace/run-stop-state.ts'
import { draftSaveDelay, SaveDraft, sameSavedDraft, savedDraft } from './workspace/saved-drafts.ts'
import { savedRoomDraft, SaveRoomDraft } from './workspace/saved-room-drafts.ts'
import { startedSide } from './workspace/side-start.ts'
import { blankDraft, echoedInput, pendingMessage, queuedRetry } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { leftParent } from './workspace/worker-panel.ts'

const storedDraft = (model: AppModel, thread: ThreadId) =>
  savedDraft(thread, model.drafts[thread] ?? blankDraft)

const withUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.includes(id) ? unsaved : [...unsaved, id]

const withoutUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.filter((thread) => thread !== id)

const saveEditor = (id: ThreadId, draft: ThreadDraft) => {
  const { submission } = draft

  const cancellation = submission?.cancellation ? submission.input.inputId : null
  const settled = (saved: boolean) => AppMessage.SettledEditorSave({ id, cancellation, saved })

  return SaveDraft.make(savedDraft(id, draft)).pipe(
    Command.match({ onSuccess: () => settled(true), onFailure: () => settled(false) }),
  )
}

export const changedDraft = (before: AppModel, id: ThreadId) =>
  AppDef.update(($) => {
    const draft = $.model.drafts[id]

    if (draft?.outbox && draft.submission && !unchangedDraft(draft, draft.submission.input)) {
      return $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, outbox: null, error: null } }),
        unsavedDrafts: (unsaved) => withUnsaved(unsaved, id),
      })
    }

    return sameSavedDraft(storedDraft($.model, id), storedDraft(before, id))
      ? $.model
      : $.evolve({ unsavedDrafts: (unsaved) => withUnsaved(unsaved, id) })
  })

const dirtyDrafts = ({ unsavedDrafts, newChatSave, groupDrafts }: AppModel) =>
  newChatSave === 'Dirty' ||
  unsavedDrafts.length > 0 ||
  Record.some(groupDrafts, (entry) => entry.save === 'Dirty')

const saveDelay = (message: typeof AppMessage.Type) =>
  Stream.fromEffect(Effect.as(Effect.sleep(draftSaveDelay), message))

export const draftSaveSubscription = (model: AppModel) =>
  dirtyDrafts(model) &&
  Subscription.make('draft-save', saveDelay(AppMessage.ElapsedDraftSaveDelay()))

export const roomSaveSubscription = ({ drafts, unsaved }: RoomPanel) =>
  unsaved.length > 0 &&
  Subscription.make(
    'draft-save-room',
    unsaved.map((key) => Hash.hash(drafts[key]?.message)),
    () => saveDelay(AppMessage.ElapsedRoomSaveDelay()),
  )

export const submittedDraft = AppDef.update('SubmittedDraft', ($, { id, newInputId }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const detail = openThread(chatThread($, id), id)

  if (pendingMessage(draft, detail) !== undefined) {
    return $.model
  }

  const submission = draftSubmission(draft, {
    id,
    inputId: newInputId,
    busy: !deliveryTarget($, draft, id),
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
    outbox: submissionOutbox($, detail, submission.input),
    awaitingEcho: null,
    sending: true,
    error: null,
    uploadErrors: [],
    continuedStop: submission.stopSequence,
  }

  const record = savedDraft(id, sending)
  const autosavePending = $.model.unsavedDrafts.includes(id)

  return $.evolve({
    savingEditors: (count) => count + 1,
    drafts: (drafts) => ({ ...drafts, [id]: sending }),
    unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
    stops: (stops) => (stops[id]?.error ? { ...stops, [id]: idleStop } : stops),
    archives: (archives) => withoutArchiveError(archives, id),
  }).run(
    SaveDraft.make(record).pipe(
      Command.match({
        onSuccess: () =>
          AppMessage.SavedSubmission({ id, inputId, pending: record.pending === true }),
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

export const draftEchoSubscription = ({ drafts }: AppModel, thread: ThreadResult) => {
  if (!AsyncResult.isSuccess(thread)) {
    return false
  }

  const { id } = thread.value
  const draft = drafts[id]
  const inputId = draft && echoedInput(thread.value, draft)
  const pending = draft?.awaitingEcho

  if (inputId === undefined && pending?.retry?.status === 'Waiting') {
    return Subscription.make(
      `delayed-echo-${id}-${pending.inputId}`,
      Stream.fromEffect(
        Effect.as(
          Effect.sleep('5 seconds'),
          AppMessage.DelayedDraftEcho({ id, inputId: pending.inputId }),
        ),
      ),
    )
  }

  return (
    inputId !== undefined &&
    Subscription.make(`echo-${id}-${inputId}`, Stream.make(AppMessage.EchoedDraft({ id, inputId })))
  )
}

const persistedDraft = ($: Parameters<typeof submittedDraft>[0], id: ThreadId, next: ThreadDraft) =>
  $.evolve({
    savingEditors: (count) => count + 1,
    drafts: (drafts) => ({ ...drafts, [id]: next }),
    unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
  }).run(saveEditor(id, next))

const confirmedDraft = (
  $: Parameters<typeof submittedDraft>[0],
  draft: ThreadDraft,
  input: SubmitThreadInput,
  awaitingEcho: ThreadDraft['awaitingEcho'],
) => {
  const side = startedSide(draft.side)

  const next = unchangedDraft(draft, input)
    ? { ...blankDraft, side, continuedStop: draft.continuedStop, awaitingEcho }
    : { ...draft, side, submission: null, outbox: null, sending: false, error: null, awaitingEcho }

  return persistedDraft($, input.id, next).evolve({
    pullRequests: (panel) => confirmedAgentDelivery(panel, input.id, input.inputId),
  })
}

const retrying = ({ awaitingEcho }: ThreadDraft, inputId: InputId) =>
  awaitingEcho?.inputId === inputId && awaitingEcho.retry?.status === 'Retrying'

const retryState = (
  draft: ThreadDraft,
  status: 'Waiting' | 'Ready' | 'Retrying',
  error: ThreadDraft['error'] = null,
) => {
  const pending = draft.awaitingEcho

  return pending?.retry
    ? {
        ...draft,
        error,
        awaitingEcho: { ...pending, retry: { ...pending.retry, status } },
      }
    : draft
}

const retryBlocked = ({ settingsSaves, stops }: AppModel, { id, runId }: ThreadDetail) =>
  settingsSaves[id]?.saving === true || stopBlocksRun(stops[id] ?? idleStop, runId)

const retryQueuedDraft = AppDef.update('RetryQueuedDraft', ($, { id, inputId }) => {
  const draft = $.model.drafts[id]
  const thread = chatThread($, id)
  const detail = composerThread($.queries.workspace, thread, { ...$.model, selected: id })

  if (!draft || !detail || thread.waiting || !activeComposer($, id)) {
    return $.model
  }

  const input = queuedRetry(draft, detail, retryBlocked($.model, detail))

  if (input?.inputId !== inputId) {
    return $.model
  }

  return draft.outbox !== null
    ? retryOutbox($, draft, input)
    : $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Retrying') }),
      }).run(sendInput(input, draft.side))
})

const settledCancellation = AppDef.update('SettledEditorSave', ($, { id, cancellation, saved }) => {
  const draft = $.model.drafts[id]

  if (draft?.submission?.input.inputId !== cancellation || !draft.submission.cancellation) {
    return $.model
  }

  const submission = saved
    ? Struct.omit(draft.submission, ['cancellation'])
    : { ...draft.submission, cancellation: 'Failed' as const }

  return $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: { ...draft, submission } }) })
})

export const saveRoomEditor = (key: string, draft: RoomDraft) => {
  const settled = (saved: boolean) => AppMessage.SettledRoomDraftSave({ key, saved })

  return SaveRoomDraft.make(savedRoomDraft(key, draft)).pipe(
    Command.match({ onSuccess: () => settled(true), onFailure: () => settled(false) }),
  )
}

const saveDirtyDrafts = AppDef.update(($) =>
  dirtyDrafts($.model)
    ? $.combine(saveChatDrafts, ($) =>
        $.evolve({
          savingEditors: (count) => count + $.model.unsavedDrafts.length,
          unsavedDrafts: [],
        }).run(
          ...$.model.unsavedDrafts.map((thread) =>
            saveEditor(thread, $.model.drafts[thread] ?? blankDraft),
          ),
        ),
      )
    : $.model,
)

const saveDirtyRooms = AppDef.update(($) => {
  const { rooms } = $.model

  return rooms.unsaved.length === 0
    ? $.model
    : $.evolve({
        rooms: { ...rooms, saving: rooms.saving + rooms.unsaved.length, unsaved: [] },
      }).run(
        ...rooms.unsaved.map((key) => saveRoomEditor(key, rooms.drafts[key] ?? blankRoomDraft)),
      )
})

export const finishDraftFlush = AppDef.update(($) => {
  if (!$.model.flushingDrafts) {
    return $.model
  }

  return $.combine(saveDirtyDrafts, saveDirtyRooms, saveDirtyParticipants, ($) => {
    const { savingEditors, failedEditorSaves, newChatSave, groupDrafts } = $.model
    const panels = [$.model.rooms, $.model.participants]

    if (
      savingEditors > 0 ||
      panels.some(({ saving }) => saving > 0) ||
      newChatSave === 'Saving' ||
      Record.some(groupDrafts, ({ save }) => save === 'Saving' || save === 'Discarding')
    ) {
      return $.model
    }

    const saved =
      failedEditorSaves.length === 0 &&
      panels.every(({ failedSaves }) => failedSaves.length === 0) &&
      newChatSave === 'Saved' &&
      Record.every(groupDrafts, ({ save }) => save === 'Saved')

    return $.evolve({ flushingDrafts: false }).emit(AppEvents.FlushedDrafts({ saved }))
  })
})

export const settledRoomSave = (key: string, saved: boolean) =>
  AppDef.update(($) =>
    $.combine(
      ($) =>
        $.evolve({
          rooms: (rooms) => ({
            ...rooms,
            saving: rooms.saving - 1,
            failedSaves: saved
              ? Arr.difference(rooms.failedSaves, [key])
              : Arr.union(rooms.failedSaves, [key]),
          }),
        }),
      finishDraftFlush,
    ),
  )

const settledEditorSave = (id: ThreadId, saved: boolean) =>
  AppDef.update(($) =>
    $.combine(
      ($) =>
        $.evolve({
          savingEditors: (count) => count - 1,
          failedEditorSaves: (failed) =>
            saved ? withoutUnsaved(failed, id) : withUnsaved(failed, id),
        }),
      finishDraftFlush,
    ),
  )

const rejectedDraft = AppDef.update(
  'RejectedDraft',
  ($, { id, inputId, reason, restoreAutosave }) => {
    const draft = $.model.drafts[id]

    if (draft && retrying(draft, inputId)) {
      return $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Ready', reason) }),
      })
    }

    if (!draft?.sending || draft.submission?.input.inputId !== inputId) {
      return $.model
    }

    const rejected = rejectedSubmission(draft, reason, $.queries.workspace)

    if (draft.outbox && rejected.outbox === null && reason !== 'Unsaved') {
      return persistedDraft($, id, rejected)
    }

    return $.evolve({
      drafts: (drafts) => ({ ...drafts, [id]: rejected }),
      unsavedDrafts: (unsaved) => (restoreAutosave ? withUnsaved(unsaved, id) : unsaved),
    })
  },
)

export const forgottenThread = (id: ThreadId, worktree: WorktreeOutcome) =>
  AppDef.update(($) =>
    $.evolve({
      ...clearedThreadChanges($, id),
      deletions: (prompts) => deletedThread(prompts, id, worktree),
      selected: (selected) => (selected === id ? null : selected),
      workerPanel: (panel) => leftParent(panel, id),
      drafts: ({ [id]: _draft, ...drafts }) => drafts,
      savingEditors: (count) => count + 1,
      pullRequests: (panel) => ({ ...panel, deliveries: Record.remove(panel.deliveries, id) }),
      unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
      archives: ({ [id]: _archive, ...archives }) => archives,
      archiveNotice: (notice) => withoutNoticed(notice, id),
    }).run(saveEditor(id, blankDraft)),
  )

export const savedDraftUpdates = {
  EditedDraft: AppDef.update('EditedDraft', ($, { id }) =>
    $.combine(editedDraft, changedDraft($.model, id)),
  ),
  SteppedPromptHistory: AppDef.update('SteppedPromptHistory', ($, { id }) =>
    $.combine(steppedPromptHistory, changedDraft($.model, id)),
  ),
  SubmittedDraft: submittedDraft,
  RetryQueuedDraft: retryQueuedDraft,
  DelayedDraftEcho: AppDef.update('DelayedDraftEcho', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    return draft?.awaitingEcho?.inputId === inputId &&
      draft.awaitingEcho.retry?.status === 'Waiting'
      ? $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Ready') }) })
      : $.model
  }),
  ...outboxUpdates,
  SavedSubmission: AppDef.update('SavedSubmission', ($, { id }) =>
    $.combine(outboxUpdates.SavedSubmission, settledEditorSave(id, true)),
  ),
  CancelledDraftRetry: AppDef.update('CancelledDraftRetry', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    return draft?.submission?.input.inputId === inputId &&
      (draft.outbox || draft.submission.cancellation === 'Failed') &&
      !draft.sending &&
      activeComposer($, id)
      ? persistedDraft($, id, {
          ...draft,
          outbox: null,
          error: null,
          submission: { ...draft.submission, cancellation: 'Saving' },
        })
      : $.model
  }),
  SettledEditorSave: AppDef.update('SettledEditorSave', ($, { id, saved }) =>
    $.combine(settledCancellation, settledEditorSave(id, saved)),
  ),
  SettledNewChatSave: AppDef.update('SettledNewChatSave', ($) =>
    $.combine(settledNewChatSave, finishDraftFlush),
  ),
  RejectedDraft: AppDef.update('RejectedDraft', ($, event) =>
    event.restoreAutosave === undefined
      ? rejectedDraft($, event)
      : $.combine(rejectedDraft, settledEditorSave(event.id, false)),
  ),
  AcceptedDraft: AppDef.update('AcceptedDraft', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    if (draft && retrying(draft, inputId)) {
      return $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Waiting') }) })
    }

    if (!draft?.sending || draft.submission?.input.inputId !== inputId) {
      return $.model
    }

    const { input } = draft.submission
    const pending = pendingMessage(draft, openThread(chatThread($, id), id))

    return confirmedDraft(
      $,
      draft,
      input,
      pending ? { ...pending, retry: { input, status: 'Waiting' } } : null,
    )
  }),
  EchoedDraft: AppDef.update('EchoedDraft', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    if (draft?.awaitingEcho?.inputId === inputId) {
      if (draft.awaitingEcho.retry) {
        return persistedDraft($, id, { ...draft, awaitingEcho: null, error: null })
      }

      return $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, awaitingEcho: null } }),
      })
    }

    return draft?.submission?.input.inputId === inputId
      ? confirmedDraft($, draft, draft.submission.input, null)
      : $.model
  }),
  DeletedThread: AppDef.update('DeletedThread', ($, { id, worktree }) =>
    $.combine(erasedParticipantDraft(id), forgottenThread(id, worktree)),
  ),
  ...newChatDraftUpdates,
  ElapsedDraftSaveDelay: saveDirtyDrafts,
  ElapsedRoomSaveDelay: saveDirtyRooms,
  RequestedDraftFlush: AppDef.update('RequestedDraftFlush', ($) =>
    $.combine(($) => $.evolve({ flushingDrafts: true }), finishDraftFlush),
  ),
}
