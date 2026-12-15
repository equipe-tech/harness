import type { InputId, ThreadId } from '@harness/contracts/ids'
import { sameMentions } from '@harness/contracts/mention'
import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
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
import { composerThread, openThread } from './app-sheet.ts'
import type { ThreadResult } from './app-sheet.ts'
import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { clearedThreadChanges } from './app-thread-changes.ts'
import { hasSendableContent } from './workspace/attachment-draft.ts'
import { withoutChips } from './workspace/chip-text.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { withoutArchiveError } from './workspace/components/ThreadArchive.ts'
import { deletedThread } from './workspace/components/ThreadDeletion.ts'
import { draftSubmission } from './workspace/draft-submission.ts'
import { submittedMentions } from './workspace/image-chips.ts'
import {
  draftSaveDelay,
  SaveDraft,
  sameSavedDraft,
  savedDraft,
  saveNewChatDraft,
} from './workspace/saved-drafts.ts'
import type { SavedDraft } from './workspace/saved-drafts.ts'
import { blankDraft, echoedInput, pendingMessage, queuedRetry } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'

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

const submittedDraft = AppDef.update('SubmittedDraft', ($, { id, newInputId }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const detail = openThread($.queries.thread, id)

  if (!activeComposer($, id) || pendingMessage(draft, detail) !== undefined) {
    return $.model
  }

  const submission = draftSubmission(draft, {
    id,
    inputId: newInputId,
    busy: detail?.status === 'Running' || $.model.settingsSaves[id]?.saving === true,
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

const sameInput = Schema.toEquivalence(SubmitThreadInput)

const unchangedDraft = (draft: ThreadDraft, input: SubmitThreadInput) => {
  if (input.continuation) {
    return !hasSendableContent({ text: draft.message.text, images: draft.images })
  }

  if (draft.submission?.restored && draft.images.length === 0) {
    const saved = withoutChips(
      { text: input.text, mentions: input.mentions ?? [] },
      (target) => target._tag === 'Image',
    )

    return (
      draft.message.text === saved.text && sameMentions(submittedMentions(draft), saved.mentions)
    )
  }

  const current = draftSubmission(
    { ...draft, sending: false, submission: null },
    {
      id: input.id,
      inputId: input.inputId,
      busy: false,
      stopping: false,
      thread: undefined,
    },
  )

  return current !== undefined && sameInput(current.input, input)
}

const persistedDraft = ($: Parameters<typeof submittedDraft>[0], id: ThreadId, next: ThreadDraft) =>
  $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: next }),
    unsavedDrafts: (unsaved) => withoutUnsaved(unsaved, id),
  }).run(autosave(savedDraft(id, next)))

const confirmedDraft = (
  $: Parameters<typeof submittedDraft>[0],
  draft: ThreadDraft,
  input: SubmitThreadInput,
  awaitingEcho: ThreadDraft['awaitingEcho'],
) => {
  const next = unchangedDraft(draft, input)
    ? { ...blankDraft, continuedStop: draft.continuedStop, awaitingEcho }
    : { ...draft, submission: null, sending: false, error: null, awaitingEcho }

  return persistedDraft($, input.id, next)
}

const sendInput = (input: SubmitThreadInput) => {
  const { id, inputId } = input

  return SendThreadInput.make(input).pipe(
    Command.match({
      onSuccess: () => AppMessage.AcceptedDraft({ id, inputId }),
      onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
    }),
  )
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

const retryQueuedDraft = AppDef.update('RetryQueuedDraft', ($, { id, inputId }) => {
  const draft = $.model.drafts[id]
  const { workspace, thread } = $.queries
  const detail = composerThread(workspace, thread, { ...$.model, selected: id })

  if (!draft || !detail || !activeComposer($, id)) {
    return $.model
  }

  const input = queuedRetry(draft, detail, $.model.settingsSaves[id]?.saving === true)

  return input?.inputId === inputId
    ? $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Retrying') }),
      }).run(sendInput(input))
    : $.model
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
  RetryQueuedDraft: retryQueuedDraft,
  DelayedDraftEcho: AppDef.update('DelayedDraftEcho', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    return draft?.awaitingEcho?.inputId === inputId &&
      draft.awaitingEcho.retry?.status === 'Waiting'
      ? $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Ready') }) })
      : $.model
  }),
  SavedSubmission: AppDef.update('SavedSubmission', ($, { id, inputId }) => {
    const draft = $.model.drafts[id]

    if (!draft?.sending || draft.submission?.input.inputId !== inputId) {
      return $.model
    }

    return $.run(sendInput(draft.submission.input))
  }),
  RejectedDraft: AppDef.update('RejectedDraft', ($, { id, inputId, reason, restoreAutosave }) => {
    const draft = $.model.drafts[id]

    if (draft && retrying(draft, inputId)) {
      return $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: retryState(draft, 'Ready', reason) }),
      })
    }

    return draft?.sending && draft.submission?.input.inputId === inputId
      ? $.evolve({
          drafts: (drafts) => ({
            ...drafts,
            [id]: { ...draft, sending: false, error: reason, continuedStop: null },
          }),
          unsavedDrafts: (unsaved) => (restoreAutosave ? withUnsaved(unsaved, id) : unsaved),
        })
      : $.model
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
    }).run(removedDraft(id)),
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
      ...unsavedDrafts.map((thread) => autosave(storedDraft($.model, thread))),
    )
  }),
}
