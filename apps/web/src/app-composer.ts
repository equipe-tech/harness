import type { ThreadId } from '@harness/contracts/ids'
import { Equal } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'

import { chatThread, sideParent } from './app-chat-thread.ts'
import { namedSources, threadCommandContext, threadCommands, threadDrawer } from './app-commands.ts'
import type { ThreadCommandMessage } from './app-commands.ts'
import { requestedCompaction } from './app-compaction.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import {
  listedThread,
  selectedId,
  shownThread,
  startingThread,
  titledWorkspace,
} from './app-queries.ts'
import { composerThread, openThread } from './app-sheet.ts'
import { requestedSideChat } from './app-side-chat-name.ts'
import { AppMessage, startupRetry } from './app-state.ts'
import {
  advancedThread,
  archiveAdvance,
  archiveRecovery,
  navigated,
  openedChat,
} from './app-thread-navigation.ts'
import type { PickedImage } from './workspace/attachment-draft.ts'
import { CancelThreadRun } from './workspace/components/Composer.ts'
import { enteredRow, hasDrawerChoice, typedAhead } from './workspace/components/ComposerDrawer.ts'
import type { ShownRow } from './workspace/components/ComposerDrawer.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import {
  ArchiveThread,
  startedArchiveChange,
  withoutArchiveError,
} from './workspace/components/ThreadArchive.ts'
import { UploadImage } from './workspace/components/UploadImage.ts'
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
import { holdsOnlyBranch } from './workspace/new-chat-draft.ts'
import { steppedPrompt } from './workspace/prompt-history.ts'
import { idleStop, stopBlocksRun } from './workspace/run-stop-state.ts'
import { completedSideCommand } from './workspace/side-command.ts'
import { withoutProblem } from './workspace/thread-compaction.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { isSideChat } from './workspace/thread-summary.ts'
import { coversCoordinator, workersOf } from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

export const uploadImages = (id: ThreadId, uploads: ReadonlyArray<PickedImage>) =>
  uploads.map(({ key, file }) =>
    UploadImage.make({ file }).pipe(
      Command.match({
        onSuccess: (attachment) => AppMessage.UploadedImage({ id, key, attachment }),
        onFailure: ({ reason }) => AppMessage.FailedImage({ id, key, reason }),
      }),
    ),
  )

export const editedDraft = AppDef.update('EditedDraft', ($, { id, message, caret, rejected }) => {
  const current = $.model.drafts[id] ?? blankDraft
  const { draft, uploads, attempted } = editedChips(current, message, rejected)
  const trigger = nextTrigger(current.trigger, message, caret, current.message)

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: { ...draft, trigger, recall: null } }),
    archives: (archives) => (attempted ? withoutArchiveError(archives, id) : archives),
    compactions: (compactions) => withoutProblem(compactions, id),
  }).run(...uploadImages(id, uploads))
})

const withTrigger = ($: AppUpdate, id: ThreadId, next: (draft: ThreadDraft) => Trigger) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const trigger = next(draft)

  return trigger === draft.trigger
    ? $.model
    : $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: { ...draft, trigger } }) })
}

export const movedCaret = AppDef.update('MovedCaret', ($, { id, caret }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const { recall } = draft

  return recall === null
    ? withTrigger($, id, () => nextTrigger(draft.trigger, draft.message, caret, 'Move'))
    : $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [id]: {
            ...draft,
            trigger: nextTrigger(draft.trigger, draft.message, caret, 'Move'),
            recall: { ...recall, caret },
          },
        }),
      })
})

export const steppedPromptHistory = AppDef.update('SteppedPromptHistory', ($, { id, step }) => {
  const draft = $.model.drafts[id] ?? blankDraft
  const { workspace } = $.queries
  const detail = openThread(chatThread($, id), id)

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

const activeThread = ({ model, queries, props }: AppUpdate, id: ThreadId) => {
  const selected = AsyncResult.isSuccess(queries.workspace)
    ? selectedId(queries.workspace, model, props.selected)
    : (model.selected ?? props.selected)

  const shown =
    selected === id || (selected !== null && sideParent({ model, queries }, id) === selected)

  return !model.composing && model.settings === null && shown
}

export const activeComposer = ($: AppUpdate, id: ThreadId) =>
  activeThread($, id) && !startingThread($.queries, id)

const currentDrawer = (
  $: AppUpdate,
  id: ThreadId,
  shownFiles: typeof $.queries.files = $.queries.files,
) => {
  const { model, queries } = $
  const draft = model.drafts[id]

  if (draft?.trigger._tag !== 'Open' || !activeComposer($, id)) {
    return undefined
  }

  const { skills } = queries
  const thread = chatThread($, id)
  const state = { ...model, selected: id }
  const workspace = titledWorkspace(queries.workspace, state)
  const detail = composerThread(workspace, thread, state)

  if (
    detail === undefined ||
    (!isSideChat(detail) && coversCoordinator(model.workerPanel, model.overlaidPanel))
  ) {
    return undefined
  }

  const connected = connectedWorkspace(queries.workspace) !== undefined
  const context = threadCommandContext(detail, model, listedThread(workspace, id), connected)

  const drawer = threadDrawer(
    draft,
    context,
    { files: shownFiles, skills, ...namedSources(workspace, detail, model) },
    model.preferences.skillsInSlashMenu,
  )

  return drawer && { drawer, draft, trigger: draft.trigger, context }
}

export const enteredDrawerRow = (
  $: AppUpdate,
  id: ThreadId,
  shown: typeof ShownRow.Type | null,
) => {
  const trigger = $.model.drafts[id]?.trigger

  if (trigger?._tag !== 'Open') {
    return undefined
  }

  const ahead = typedAhead(shown, trigger)
  const current = currentDrawer($, id, ahead ? AsyncResult.initial(true) : $.queries.files)
  const entered = current && enteredRow(current.drawer, shown)

  return ahead && entered !== 'Wait' && entered?._tag === 'RanCommand' ? 'Wait' : entered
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

export const placedMention = AppDef.update('PickedMention', ($, { id, label, target }) => {
  const draft = $.model.drafts[id]

  if (draft?.trigger._tag !== 'Open') {
    return $.model
  }

  const message = withTriggerChip(draft.message, draft.trigger, { label, target })

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: { ...draft, message, trigger: closedTrigger } }),
  })
})

export const pickedMention = AppDef.update('PickedMention', ($, choice) =>
  hasDrawerChoice(currentDrawer($, choice.id)?.drawer, choice) ? placedMention($, choice) : $.model,
)

export const changedModelMenu = AppDef.update('ChangedModelMenu', ($, { id, open }) =>
  $.evolve({ modelMenu: (current) => (open ? id : current === id ? null : current) }),
)

const retriedStartup = AppDef.update('RetriedStartup', ($, { id, inputId, revision }) => {
  const { thread, workspace } = $.queries
  const startup = openThread(thread, id)?.startup

  if (
    !activeThread($, id) ||
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.preview ||
    startup?.failure === undefined ||
    startup.request.inputId !== inputId ||
    startup.revision !== revision ||
    startupRetry($.model.startupRetries, id, revision) === 'Pending'
  ) {
    return $.model
  }

  return $.evolve({
    startupRetries: (retries) => ({ ...retries, [id]: { revision, status: 'Pending' as const } }),
  }).run(
    CreateThread.make(startup.request).pipe(
      Command.match({
        onSuccess: () => Component.noop,
        onFailure: ({ reason }) => AppMessage.FailedStartupRetry({ id, revision, reason }),
      }),
    ),
  )
})

export const startupUpdates = {
  RetriedStartup: retriedStartup,
  FailedStartupRetry: AppDef.update('FailedStartupRetry', ($, { id, revision, reason }) =>
    $.evolve({
      startupRetries: (retries) =>
        startupRetry(retries, id, revision) === 'Pending'
          ? { ...retries, [id]: { revision, status: reason } }
          : retries,
    }),
  ),
}

export const startedChat = AppDef.update('StartedChat', ($, { project, group }) => {
  const { chatProject, newChatDraft, creating } = $.model

  const hiddenDraft =
    chatProject !== null && newChatDraft !== null && newChatDraft.project !== chatProject

  const opened = {
    ...openedChat($.queries, project, creating !== null || hiddenDraft),
    ...navigated,
    chatGroup: group ?? null,
  }

  if (group !== undefined || $.model.chatGroup !== null) {
    return $.evolve({ ...opened, chatStart: (start) => start + 1 })
  }

  return holdsOnlyBranch($.model.newChatDraft)
    ? $.evolve({
        ...opened,
        chatStart: (start) => start + 1,
        newChatDraft: null,
        newChatRevision: (revision) => revision + 1,
        newChatSave: 'Dirty',
      })
    : $.evolve(opened)
})

export const requestedStop = AppDef.update('RequestedStop', ($, { id, runId }) =>
  startingThread($.queries, id) || stopBlocksRun($.model.stops[id] ?? idleStop, runId)
    ? $.model
    : $.evolve({
        drafts: (drafts) => {
          const draft = drafts[id]

          return draft === undefined
            ? drafts
            : {
                ...drafts,
                [id]: { ...draft, error: null, outbox: draft.outbox ? ('Manual' as const) : null },
              }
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

export const requestedArchive = AppDef.update('RequestedArchive', ($, { _tag, ...request }) => {
  const { id } = request
  const archives = startedArchiveChange($.model.archives, id, 'Archived')

  if (startingThread($.queries, id) || archives === undefined) {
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
        ArchiveThread.make(request).pipe(
          Command.match({
            onSuccess: (receipt) =>
              AppMessage.ArchivedThread({ id, sequence, advance: advance ?? null, ...receipt }),
            onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
          }),
        ),
      ),
    ($) => {
      if (advance === undefined) {
        return $.model
      }

      return advance.next === null
        ? $.evolve(openedChat($.queries, advance.project))
        : advancedThread($, advance.next)
    },
    ($) =>
      $.evolve({
        archiveRecovery: archiveRecovery($, id, advance === undefined ? 'InPlace' : 'Advance'),
      }),
  )
})

const commandStep = ($: AppUpdate, message: ThreadCommandMessage) => {
  switch (message._tag) {
    case 'ChangedModelMenu':
      return changedModelMenu($, message)
    case 'RequestedStop':
      return requestedStop($, message)
    case 'RequestedCompaction':
      return requestedCompaction($, message)
    case 'RequestedArchive':
      return requestedArchive($, message)
    case 'StartedChat':
      return startedChat($, message)
    case 'RequestedSideChat':
      return requestedSideChat($, message)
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

  const asks = message._tag === 'RequestedSideChat' && kept.text.trim() !== ''

  const next = {
    ...draft,
    message: asks ? completedSideCommand(name, kept) : kept,
    trigger: closedTrigger,
  }

  return $.combine(
    ($) => $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: next }) }),
    ($) => (asks ? $.model : commandStep($, message)),
  )
})
