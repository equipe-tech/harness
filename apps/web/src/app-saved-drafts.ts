import type { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Stream, Struct } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import {
  activeComposer,
  editedDraft,
  pickedMention,
  ranCommand,
  steppedPromptHistory,
} from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import {
  deliveryTarget,
  disconnectedOutbox,
  outboxUpdates,
  retryOutbox,
  sendInput,
  submissionOutbox,
} from './app-draft-outbox.ts'
import { openThread } from './app-sheet.ts'
import type { ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage, idleStop } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { clearedThreadChanges } from './app-thread-changes.ts'
import { withoutArchiveError } from './workspace/components/ThreadArchive.ts'
import { deletedThread } from './workspace/components/ThreadDeletion.ts'
import { draftSubmission, unchangedDraft } from './workspace/draft-submission.ts'
import {
  draftSaveDelay,
  SaveDraft,
  sameSavedDraft,
  savedDraft,
  saveNewChatDraft,
} from './workspace/saved-drafts.ts'
import {
  blankDraft,
  echoedInput,
  pendingMessage,
  retryInput,
  staleSteer,
  targetRun,
} from './workspace/thread-draft.ts'
import type { DraftInput, ThreadDraft } from './workspace/thread-draft.ts'

const storedDraft = (model: AppModel, thread: ThreadId) =>
  savedDraft(thread, model.drafts[thread] ?? blankDraft)

const withUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.includes(id) ? unsaved : [...unsaved, id]

const withoutUnsaved = (unsaved: ReadonlyArray<ThreadId>, id: ThreadId) =>
  unsaved.filter((thread) => thread !== id)

const saveEditor = (id: ThreadId, draft: ThreadDraft) => {
  const { submission } = draft

  const settled = (saved: boolean) =>
    submission?.cancellation
      ? AppMessage.SettledDraftCancellation({ id, inputId: submission.input.inputId, saved })
      : Component.noop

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

const writeNewChat = (draft: AppModel['newChatDraft'], revision: number) =>
  saveNewChatDraft(draft).pipe(
    Command.match({
      onSuccess: () => AppMessage.SettledNewChatSave({ revision, saved: true }),
      onFailure: () => AppMessage.SettledNewChatSave({ revision, saved: false }),
    }),
  )

export const draftSaveSubscription = ({ unsavedDrafts, newChatSave }: AppModel) =>
  (newChatSave === 'Dirty' || unsavedDrafts.length > 0) &&
  Subscription.make(
    'draft-save',
    Stream.fromEffect(Effect.as(Effect.sleep(draftSaveDelay), AppMessage.ElapsedDraftSaveDelay())),
  )

const submittedDraft = AppDef.update('SubmittedDraft', ($, { id, runId, newInputId }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const detail = openThread($.queries.thread, id)

  if (pendingMessage(draft, detail) !== undefined) {
    return $.model
  }

  const submission = draftSubmission(draft, {
    id,
    runId,
    inputId: newInputId,
    busy: !deliveryTarget($, draft, id, runId),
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
    drafts: (drafts) => ({ ...drafts, [id]: next }),
    unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
  }).run(saveEditor(id, next))

const confirmedDraft = (
  $: Parameters<typeof submittedDraft>[0],
  draft: ThreadDraft,
  input: DraftInput,
  awaitingEcho: ThreadDraft['awaitingEcho'],
) => {
  const next = unchangedDraft(draft, input)
    ? { ...blankDraft, continuedStop: draft.continuedStop, awaitingEcho }
    : { ...draft, submission: null, outbox: null, sending: false, error: null, awaitingEcho }

  return persistedDraft($, input.id, next)
}

const retainAttachments = (draft: ThreadDraft, error: ThreadDraft['error']) => {
  const { submission } = draft

  if (!submission?.input.attachmentIds?.length || error === 'Unsaved') {
    return false
  }

  return (
    (submission.restored && draft.message.text.trim() === '') ||
    ('runId' in submission.input && (error === 'Busy' || error === 'RunChanged'))
  )
}

const rejectedOutbox = (
  draft: ThreadDraft,
  error: ThreadDraft['error'],
  workspace: WorkspaceResult,
): ThreadDraft['outbox'] => {
  if (error === 'Unavailable') {
    return disconnectedOutbox(draft, workspace) ?? draft.outbox
  }

  return draft.outbox && retainAttachments(draft, error) ? 'Manual' : null
}

const rejectedSubmission = (
  draft: ThreadDraft,
  error: ThreadDraft['error'],
  workspace: WorkspaceResult,
): ThreadDraft => ({
  ...draft,
  sending: false,
  error,
  continuedStop: null,
  outbox: rejectedOutbox(draft, error, workspace),
})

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

const retryQueuedDraft = AppDef.update('RetryQueuedDraft', ($, { id, inputId }) => {
  const draft = $.model.drafts[id]
  const input = draft && retryInput(draft)

  if (!draft || input?.inputId !== inputId || !deliveryTarget($, draft, id, targetRun(input))) {
    return $.model
  }

  return draft.outbox !== null
    ? retryOutbox($, draft, input)
    : $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Retrying') }),
      }).run(sendInput(input))
})

const dismissStaleReceipt = (
  $: Parameters<typeof submittedDraft>[0],
  id: ThreadId,
  draft: ThreadDraft,
) => {
  const thread = openThread($.queries.thread, id)

  return thread && staleSteer(thread, draft)
    ? persistedDraft($, id, { ...draft, awaitingEcho: null, error: null })
    : $.model
}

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
  RetryQueuedDraft: retryQueuedDraft,
  DelayedDraftEcho: AppDef.update('DelayedDraftEcho', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    return draft?.awaitingEcho?.inputId === inputId &&
      draft.awaitingEcho.retry?.status === 'Waiting'
      ? $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Ready') }) })
      : $.model
  }),
  ...outboxUpdates,
  CancelledDraftRetry: AppDef.update('CancelledDraftRetry', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    if (!draft || !activeComposer($, id)) {
      return $.model
    }

    if (draft.awaitingEcho?.inputId === inputId) {
      return dismissStaleReceipt($, id, draft)
    }

    return draft.submission?.input.inputId === inputId &&
      (draft.outbox || draft.submission.cancellation === 'Failed') &&
      !draft.sending
      ? persistedDraft($, id, {
          ...draft,
          outbox: null,
          error: null,
          submission: { ...draft.submission, cancellation: 'Saving' },
        })
      : $.model
  }),
  SettledDraftCancellation: AppDef.update(
    'SettledDraftCancellation',
    ($, { id, inputId, saved }) => {
      const draft = $.model.drafts[id]

      if (draft?.submission?.input.inputId !== inputId || !draft.submission.cancellation) {
        return $.model
      }

      const submission = saved
        ? Struct.omit(draft.submission, ['cancellation'])
        : { ...draft.submission, cancellation: 'Failed' as const }

      return $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: { ...draft, submission } }) })
    },
  ),
  RejectedDraft: AppDef.update('RejectedDraft', ($, { id, inputId, reason, restoreAutosave }) => {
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
  }),
  AcceptedDraft: AppDef.update('AcceptedDraft', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    if (draft && retrying(draft, inputId)) {
      return $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Waiting') }) })
    }

    if (!draft?.sending || draft.submission?.input.inputId !== inputId) {
      return $.model
    }

    const { input } = draft.submission
    const pending = pendingMessage(draft, openThread($.queries.thread, id))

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
    $.evolve({
      ...clearedThreadChanges($, id),
      deletion: (prompt) => deletedThread(prompt, id, worktree),
      selected: (selected) => (selected === id ? null : selected),
      drafts: ({ [id]: _draft, ...drafts }) => drafts,
      unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
      archives: ({ [id]: _archive, ...archives }) => archives,
      archiveNotice: (notice) => (notice?.id === id ? null : notice),
    }).run(saveEditor(id, blankDraft)),
  ),
  SubmittedChat: AppDef.update('SubmittedChat', ($, { inputId }) => {
    const revision = $.model.newChatRevision + 1

    return $.evolve({
      composing: true,
      creating: inputId,
      newChatDraft: null,
      newChatRevision: revision,
      newChatSave: $.model.newChatDraft ? 'Saving' : 'Saved',
    }).run(...($.model.newChatDraft ? [writeNewChat(null, revision)] : []))
  }),
  ChangedNewChatDraft: AppDef.update('ChangedNewChatDraft', ($, { draft }) =>
    $.evolve({
      newChatDraft: draft,
      newChatRevision: (revision) => revision + 1,
      newChatSave: 'Dirty',
    }),
  ),
  SettledNewChatSave: AppDef.update('SettledNewChatSave', ($, { revision, saved }) =>
    $.model.newChatRevision === revision
      ? $.evolve({ newChatSave: saved ? 'Saved' : 'Failed' })
      : $.model,
  ),
  ElapsedDraftSaveDelay: AppDef.update('ElapsedDraftSaveDelay', ($) => {
    const { newChatDraft, newChatSave, newChatRevision, unsavedDrafts } = $.model

    return $.evolve({
      unsavedDrafts: [],
      newChatSave: newChatSave === 'Dirty' ? 'Saving' : newChatSave,
    }).run(
      ...(newChatSave === 'Dirty' ? [writeNewChat(newChatDraft, newChatRevision)] : []),
      ...unsavedDrafts.map((thread) => saveEditor(thread, $.model.drafts[thread] ?? blankDraft)),
    )
  }),
}
