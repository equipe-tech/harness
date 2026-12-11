import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { threadCommandContext, threadCommands } from './app-commands.ts'
import type { ThreadCommandMessage } from './app-commands.ts'
import { AppDef } from './app-definition.ts'
import { shownThread } from './app-queries.ts'
import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import { archiveAdvance } from './app-thread-navigation.ts'
import type { PickedImage } from './workspace/attachment-draft.ts'
import { CancelThreadRun, SendThreadInput, UploadImage } from './workspace/components/Composer.ts'
import {
  ArchiveThread,
  changedArchive,
  withoutArchiveError,
} from './workspace/components/ThreadArchive.ts'
import { commandMessage } from './workspace/composer-commands.ts'
import {
  closedTrigger,
  dismissedTrigger,
  highlightedRow,
  nextTrigger,
  withoutTriggerText,
  withTriggerChip,
} from './workspace/composer-trigger.ts'
import type { Trigger } from './workspace/composer-trigger.ts'
import { draftSubmission } from './workspace/draft-submission.ts'
import { editedChips } from './workspace/image-chips.ts'
import { movedRecall, steppedPrompt } from './workspace/prompt-history.ts'
import { blankDraft, updateDraft } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { closedPanel, workersOf } from './workspace/worker-panel.ts'

type Update = Parameters<typeof startedChat>[0]

export const uploadImages = (id: ThreadId, uploads: ReadonlyArray<PickedImage>) =>
  uploads.map(({ key, file }) =>
    UploadImage.make({ file }).pipe(
      Command.match({
        onSuccess: (attachment) => AppMessage.UploadedImage({ id, key, attachment }),
        onFailure: ({ reason }) => AppMessage.FailedImage({ id, key, reason }),
      }),
    ),
  )

export const editedDraft = AppDef.update('EditedDraft', ($, { id, message, caret }) => {
  const current = $.model.drafts[id] ?? blankDraft
  const { draft, uploads, attempted } = editedChips(current, message)
  const trigger = nextTrigger(current.trigger, message, caret)

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: { ...draft, trigger, recall: null } }),
    archives: (archives) => (attempted ? withoutArchiveError(archives, id) : archives),
  }).run(...uploadImages(id, uploads))
})

const withTrigger = ($: Update, id: ThreadId, next: (draft: ThreadDraft) => Trigger) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const trigger = next(draft)

  return trigger === draft.trigger
    ? $.model
    : $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: { ...draft, trigger } }) })
}

export const movedCaret = AppDef.update('MovedCaret', ($, { id, caret }) => {
  const draft = $.model.drafts[id] ?? blankDraft

  return draft.recall === null
    ? withTrigger($, id, () => nextTrigger(draft.trigger, draft.message, caret))
    : $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [id]: {
            ...draft,
            trigger: nextTrigger(draft.trigger, draft.message, caret),
            recall: movedRecall(draft.recall, caret),
          },
        }),
      })
})

export const steppedPromptHistory = AppDef.update('SteppedPromptHistory', ($, { id, step }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const { thread, workspace } = $.queries
  const detail = AsyncResult.isSuccess(thread) && thread.value.id === id ? thread.value : undefined

  const workers =
    detail && AsyncResult.isSuccess(workspace) ? workersOf(workspace.value, detail) : []

  const recalled =
    detail === undefined || draft.trigger._tag === 'Open'
      ? undefined
      : steppedPrompt(draft, detail, workers, step)

  return recalled === undefined
    ? $.model
    : $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [id]: {
            ...draft,
            ...recalled,
            trigger: dismissedTrigger(
              nextTrigger(closedTrigger, recalled.message, recalled.recall?.placed ?? null),
            ),
          },
        }),
      })
})

export const highlightedDrawerRow = AppDef.update('HighlightedDrawerRow', ($, { id, row }) =>
  withTrigger($, id, (draft) => highlightedRow(draft.trigger, row)),
)

export const closedDrawer = AppDef.update('ClosedDrawer', ($, { id }) =>
  withTrigger($, id, (draft) => dismissedTrigger(draft.trigger)),
)

export const pickedMention = AppDef.update('PickedMention', ($, { id, label, target }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const { trigger } = draft

  if (trigger._tag !== 'Open' || draft.sending) {
    return $.model
  }

  const message = withTriggerChip(draft.message, trigger, { label, target })

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: { ...draft, message, trigger: closedTrigger } }),
  })
})

export const changedModelMenu = AppDef.update('ChangedModelMenu', ($, { id, open }) =>
  $.evolve({ modelMenu: (current) => (open ? id : current === id ? null : current) }),
)

export const submittedDraft = AppDef.update('SubmittedDraft', ($, { id, newInputId }) => {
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

  const { input, continuedStop } = submission
  const { inputId } = input

  return $.evolve({
    drafts: (drafts) =>
      updateDraft(drafts, id, () => ({
        ...draft,
        submitted: input,
        sending: true,
        error: null,
        uploadErrors: [],
        continuedStop,
      })),
    stops: (stops) => (stops[id]?.error ? { ...stops, [id]: idleStop } : stops),
    archives: (archives) => withoutArchiveError(archives, id),
  }).run(
    SendThreadInput.make(input).pipe(
      Command.match({
        onSuccess: () => AppMessage.AcceptedDraft({ id, inputId }),
        onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
      }),
    ),
  )
})

export const startedChat = AppDef.update('StartedChat', ($, { project }) =>
  $.evolve({
    composing: true,
    chatProject: project ?? null,
    chatStart: (start) => (project === undefined ? start : start + 1),
    panelOpen: false,
    search: null,
    workerPanel: closedPanel,
    settings: null,
    modelMenu: null,
  }),
)

export const requestedStop = AppDef.update('RequestedStop', ($, { id, runId }) =>
  stopBlocksRun($.model.stops[id] ?? idleStop, runId)
    ? $.model
    : $.evolve({
        drafts: (drafts) => {
          const draft = drafts[id]

          return draft === undefined ? drafts : { ...drafts, [id]: { ...draft, error: null } }
        },
        stops: (stops) => ({ ...stops, [id]: { runId, sending: true, error: null } }),
        archives: (archives) => withoutArchiveError(archives, id),
      }).run(
        CancelThreadRun.make({ id, runId }).pipe(
          Command.match({
            onSuccess: () => AppMessage.StoppedRun({ id, runId }),
            onFailure: ({ reason }) => AppMessage.FailedStop({ id, runId, reason }),
          }),
        ),
      ),
)

export const requestedArchive = AppDef.update('RequestedArchive', ($, { id }) =>
  $.model.archives[id]?.sending === true
    ? $.evolve({ threadOptions: false, threadMenu: null })
    : $.evolve({
        selected: (selected) => selected ?? shownThread($.queries.thread),
        threadOptions: false,
        threadMenu: null,
        archives: (archives) =>
          changedArchive(archives, id, { sending: true, worktree: null, error: null }),
        archiveAdvance: (plan) => archiveAdvance($.queries, $.model, $.props.selected, id) ?? plan,
      }).run(
        ArchiveThread.make({ id }).pipe(
          Command.match({
            onSuccess: (worktree) => AppMessage.ArchivedThread({ id, worktree }),
            onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
          }),
        ),
      ),
)

const commandStep = ($: Update, message: ThreadCommandMessage) => {
  switch (message._tag) {
    case 'ChangedModelMenu':
      return changedModelMenu($, message)
    case 'RequestedStop':
      return requestedStop($, message)
    case 'RequestedArchive':
      return requestedArchive($, message)
    case 'StartedChat':
      return startedChat($, message)
  }
}

export const ranCommand = AppDef.update('RanCommand', ($, { id, name }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const { trigger } = draft
  const thread = $.queries.thread

  const message =
    AsyncResult.isSuccess(thread) && thread.value.id === id && !draft.sending
      ? commandMessage(threadCommands, threadCommandContext(thread.value, $.model), name)
      : undefined

  const kept = trigger._tag === 'Open' ? withoutTriggerText(draft.message, trigger) : undefined

  if (kept === undefined || message === undefined) {
    return $.model
  }

  const removed = { ...draft, message: kept, trigger: closedTrigger }

  return $.combine(
    ($) => $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: removed }) }),
    ($) => commandStep($, message),
  )
})
