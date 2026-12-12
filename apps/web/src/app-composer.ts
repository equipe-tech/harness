import type { ThreadId } from '@harness/contracts/ids'
import { Equal } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { threadCommandContext, threadCommands, threadDrawer } from './app-commands.ts'
import type { ThreadCommandMessage } from './app-commands.ts'
import { AppDef } from './app-definition.ts'
import { selectedId, shownThread, titledWorkspace } from './app-queries.ts'
import { composerThread } from './app-sheet.ts'
import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import { archiveAdvance, archiveRecovery, pickedThread } from './app-thread-navigation.ts'
import type { PickedImage } from './workspace/attachment-draft.ts'
import { CancelThreadRun, UploadImage } from './workspace/components/Composer.ts'
import { hasDrawerChoice } from './workspace/components/ComposerDrawer.ts'
import {
  ArchiveThread,
  startedArchiveChange,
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
import { editedChips } from './workspace/image-chips.ts'
import { movedRecall, steppedPrompt } from './workspace/prompt-history.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { closedPanel, coversCoordinator, workersOf } from './workspace/worker-panel.ts'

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

export const activeComposer = ({ model, queries, props }: Update, id: ThreadId) => {
  const selected = AsyncResult.isSuccess(queries.workspace)
    ? selectedId(queries.workspace, model, props.selected)
    : (model.selected ?? props.selected)

  return !model.composing && model.settings === null && selected === id
}

const currentDrawer = ($: Update, id: ThreadId) => {
  const { model, queries } = $
  const draft = model.drafts[id]

  if (
    draft?.trigger._tag !== 'Open' ||
    !activeComposer($, id) ||
    coversCoordinator(model.workerPanel, model.overlaidPanel)
  ) {
    return undefined
  }

  const { thread, files, skills } = queries
  const state = { ...model, selected: id }
  const workspace = titledWorkspace(queries.workspace, state)
  const detail = composerThread(workspace, thread, state)

  if (detail === undefined) {
    return undefined
  }

  const workers =
    draft.trigger.character === '@' && AsyncResult.isSuccess(workspace)
      ? workersOf(workspace.value, detail)
      : []

  const context = threadCommandContext(detail, model)

  const drawer = threadDrawer(
    draft,
    context,
    { files, skills, workers },
    model.preferences.skillsInSlashMenu,
  )

  return drawer && { drawer, draft, trigger: draft.trigger, context }
}

export const highlightedDrawerRow = AppDef.update(
  'HighlightedDrawerRow',
  ($, { id, row, trigger }) => {
    const current = currentDrawer($, id)

    return !current?.drawer.rows.some(({ key }) => key === row) ||
      !Equal.equals(current.trigger, trigger)
      ? $.model
      : withTrigger($, id, (draft) => highlightedRow(draft.trigger, row))
  },
)

export const closedDrawer = AppDef.update('ClosedDrawer', ($, { id, trigger }) =>
  activeComposer($, id) && Equal.equals($.model.drafts[id]?.trigger, trigger)
    ? withTrigger($, id, () => dismissedTrigger(trigger))
    : $.model,
)

export const pickedMention = AppDef.update('PickedMention', ($, choice) => {
  const { id, label, target } = choice
  const current = currentDrawer($, id)

  if (!current || !hasDrawerChoice(current.drawer, choice)) {
    return $.model
  }

  const { draft, trigger } = current
  const message = withTriggerChip(draft.message, trigger, { label, target })

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: { ...draft, message, trigger: closedTrigger } }),
  })
})

export const changedModelMenu = AppDef.update('ChangedModelMenu', ($, { id, open }) =>
  $.evolve({ modelMenu: (current) => (open ? id : current === id ? null : current) }),
)

export const startedChat = AppDef.update('StartedChat', ($, { project }) =>
  $.evolve({
    composing: true,
    previousThread: shownThread($.queries.thread),
    hoveredThread: null,
    archiveRecovery: null,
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

export const requestedArchive = AppDef.update('RequestedArchive', ($, { id }) => {
  const archives = startedArchiveChange($.model.archives, id, 'Archived')

  if (archives === undefined) {
    return $.evolve({ threadOptions: false, threadMenu: null })
  }

  const advance = archiveAdvance($.queries, $.model, $.props.selected, id)
  const sequence = $.model.archiveSequence + 1

  return $.combine(
    ($) =>
      $.evolve({
        selected:
          selectedId($.queries.workspace, $.model, $.props.selected) ??
          $.model.selected ??
          shownThread($.queries.thread),
        threadOptions: false,
        threadMenu: null,
        archiveSequence: sequence,
        archives,
      }).run(
        ArchiveThread.make({ id }).pipe(
          Command.match({
            onSuccess: (worktree) => AppMessage.ArchivedThread({ id, worktree, sequence }),
            onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
          }),
        ),
      ),
    ($) => {
      if (advance === undefined) {
        return $.model
      }

      return advance.next === null
        ? startedChat($, AppMessage.StartedChat({ project: advance.project }))
        : pickedThread($, AppMessage.PickedThread({ id: advance.next }))
    },
    ($) =>
      $.evolve({
        archiveRecovery: archiveRecovery($, id, advance === undefined ? 'InPlace' : 'Advance'),
      }),
  )
})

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

export const ranCommand = AppDef.update('RanCommand', ($, choice) => {
  const { id, name } = choice
  const current = currentDrawer($, id)

  if (!current || !hasDrawerChoice(current.drawer, choice)) {
    return $.model
  }

  const { draft, trigger, context } = current
  const message = commandMessage(threadCommands, context, name)
  const kept = withoutTriggerText(draft.message, trigger)

  if (kept === undefined || message === undefined) {
    return $.model
  }

  const removed = { ...draft, message: kept, trigger: closedTrigger }

  return $.combine(
    ($) => $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: removed }) }),
    ($) => commandStep($, message),
  )
})
