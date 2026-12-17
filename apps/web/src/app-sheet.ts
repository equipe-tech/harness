import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { activitySlots } from './app-activity.ts'
import { threadCommandContext, threadDrawer } from './app-commands.ts'
import type { Mentionable, MentionSources } from './app-commands.ts'
import { escapeMessage } from './app-escape.ts'
import { newChat } from './app-new-chat.ts'
import { retainedEditor } from './app-retained-thread.ts'
import { threadStartup } from './app-startup.ts'
import { AppMessage, foreground, idleStop, stopBlocksRun } from './app-state.ts'
import type { AppModel, Stop } from './app-state.ts'
import { stopRetry, submitDraft } from './app-stop-retry.ts'
import { backdrop, paintBackdrop } from './settings/components/Backdrop.ts'
import type { Preferences } from './settings/preferences.ts'
import type { FileRejection } from './workspace/attachment-draft.ts'
import { pickedImages } from './workspace/attachment-draft.ts'
import { composer, imageDropArea } from './workspace/components/Composer.ts'
import type { ImageControls } from './workspace/components/Composer.ts'
import { conversation } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { JumpToLatest } from './workspace/components/JumpToLatest.ts'
import { QuestionCard } from './workspace/components/QuestionCard.ts'
import { threadChangeFailureText, idleArchiveChange } from './workspace/components/ThreadArchive.ts'
import type { ArchiveChange } from './workspace/components/ThreadArchive.ts'
import { idleSettingsSave } from './workspace/components/ThreadModelMenu.ts'
import type { SettingsSave } from './workspace/components/ThreadModelMenu.ts'
import { threadOptions } from './workspace/components/ThreadOptions.ts'
import { threadTitleBar } from './workspace/components/ThreadTitleBar.ts'
import { TurnNavigator } from './workspace/components/TurnNavigator.ts'
import { workersOpener } from './workspace/components/Workers.ts'
import type { WorkerActions } from './workspace/components/Workers.ts'
import type { Caret } from './workspace/composer-trigger.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { steppedPrompt } from './workspace/prompt-history.ts'
import type { HistoryStep } from './workspace/prompt-history.ts'
import { runContinuation } from './workspace/run-continuation.ts'
import { composerNotice, outboxNotice, runNotice } from './workspace/run-notice.ts'
import { unrecordedStopText } from './workspace/run-stop.ts'
import type { WatchedWorkspace } from './workspace/services/WorkspaceClient.ts'
import {
  acceptsImages,
  blankDraft,
  draftBlocked,
  pendingMessage,
  queuedRetry,
} from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { archiveState } from './workspace/thread-summary.ts'
import { hasMultipleTurns, turnPreviews } from './workspace/turns.ts'
import { coversCoordinator, workersOf } from './workspace/worker-panel.ts'
import { workspaceNotice } from './workspace/workspace-notice.ts'
import { zenProgress, zenTranscript } from './workspace/zen-timeline.ts'

export const workerActions: WorkerActions<typeof AppMessage.Type> = {
  toggledTray: AppMessage.ToggledWorkerTray(),
  openedWorker: (id) => AppMessage.OpenedWorker({ id }),
  openedOverview: AppMessage.OpenedWorkerOverview(),
  openedCommand: (target) => AppMessage.OpenedCommand({ target }),
  closedCommand: AppMessage.ClosedCommandTab(),
  deletedCommand: (id, target) => AppMessage.RequestedCommandDeletion({ id, target }),
  retriedCommands: AppMessage.RetriedCommands(),
  toggledCommands: AppMessage.ToggledCommandTray(),
  closedTab: AppMessage.ClosedWorkerTab(),
  closedPanel: AppMessage.ClosedWorkerPanel(),
  toggledMaximized: AppMessage.ToggledWorkerPanelSize(),
  startedResize: (x, pointer) => AppMessage.StartedPanelResize({ x, pointer }),
  movedResize: (x, pointer) => AppMessage.MovedPanelResize({ x, pointer }),
  cancelledResize: AppMessage.CancelledPanelResize(),
  nudgedWidth: (steps) => AppMessage.NudgedPanelWidth({ steps }),
}

export type H = Html.H<typeof AppMessage.Type>

export type WorkspaceResult = AsyncResult.AsyncResult<typeof WatchedWorkspace.Type, WorkspaceError>

export type ThreadResult = AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>

export const isComposing = (
  workspace: WorkspaceResult,
  composing: boolean,
  selected: ThreadId | null,
) =>
  AsyncResult.isSuccess(workspace) && !workspace.value.preview && (composing || selected === null)

const optionsControl = (
  h: H,
  state: AppModel,
  { detail: thread, summary }: Parameters<typeof threadTitleBar>[1],
) =>
  thread !== undefined &&
  !thread.starting &&
  thread.coordinator === undefined &&
  threadOptions(h, {
    open: state.threadOptions,
    ...archiveState(thread, state.archives[thread.id], summary),
    changedOpen: (open) => AppMessage.ChangedThreadOptions({ open }),
    archive: AppMessage.RequestedArchive({ id: thread.id }),
    unarchive: AppMessage.RequestedUnarchive({ id: thread.id }),
    remove: AppMessage.RequestedDelete({ id: thread.id }),
  })

const sheetHeader = (
  h: H,
  state: AppModel,
  bar: Parameters<typeof threadTitleBar>[1],
  workers = false,
  live = false,
) =>
  h.header.class('sheet-header').children(
    h.button
      .class('toggle-sidebar')
      .attrs({
        type: 'button',
        'aria-label': 'Toggle workspace sidebar',
        'aria-controls': 'workspace-sidebar',
        'aria-expanded': `${state.panelOpen}`,
      })
      .on('click', AppMessage.ToggledSidebar())
      .children(icon(h, 'panel')),
    h.button
      .class(`toggle-rail ${buttonClass({ variant: 'ghost', iconOnly: true })}`)
      .attrs({
        type: 'button',
        'aria-label': state.rail.collapsed
          ? 'Expand workspace sidebar'
          : 'Collapse workspace sidebar',
        'aria-controls': 'workspace-sidebar',
        'aria-expanded': `${!state.rail.collapsed}`,
      })
      .on('click', AppMessage.ToggledRail())
      .children(icon(h, 'panel')),
    ...threadTitleBar(h, bar),
    live && optionsControl(h, state, bar),
    workers && !bar.detail?.starting && !state.workerPanel.open && workersOpener(h, workerActions),
  )

export const openThread = (thread: ThreadResult, selected: ThreadId | null) =>
  AsyncResult.isSuccess(thread) && thread.value.id === selected ? thread.value : undefined

const visibleProgress = (thread: ThreadDetail, display: Preferences['workDisplay']) =>
  display === 'Zen'
    ? zenProgress(thread)
    : {
        sequence: thread.sequence,
        streamed: thread.streaming?.length ?? 0,
        notice: unrecordedStopText(thread) ?? null,
      }

const composerSlots = (
  h: H,
  thread: ThreadDetail,
  state: AppModel,
  workers: ReadonlyArray<ThreadSummary>,
  live: boolean,
) => {
  const { badge, commands, tray } = activitySlots(h, thread, workers, state, live, workerActions)

  const jump = JumpToLatest(h, {
    key: `latest-${thread.id}`,
    props: { progress: visibleProgress(thread, state.preferences.workDisplay) },
  })

  return { above: h.div.class('composer-pills').children(jump, badge, commands), tray }
}

const questionArea = (
  h: H,
  thread: ThreadDetail,
  question: NonNullable<ThreadDetail['pendingQuestion']>,
  live: boolean,
  stop: typeof Stop.Type,
  slots: ReturnType<typeof composerSlots>,
  archive: ArchiveChange,
) => {
  const notice =
    archive.error === null
      ? runNotice(thread, blankDraft, stop)
      : threadChangeFailureText(archive.error, 'archive')

  return h.section
    .class('composer-area')
    .attr('aria-label', question.questions.length === 1 ? 'Question' : 'Questions')
    .children(
      slots.above,
      slots.tray,
      notice !== undefined && h.p.class('composer-notice').attr('role', 'alert').children(notice),
      QuestionCard(h, {
        key: `${thread.id}-${question.toolCallId}`,
        props: {
          id: thread.id,
          toolCallId: question.toolCallId,
          questions: question.questions,
          live,
        },
      }),
    )
}

const turnNavigator = (
  h: H,
  timeline: ThreadDetail['timeline'],
  id: ThreadId,
  display: Preferences['workDisplay'],
) => {
  const turns = turnPreviews(display === 'Zen' ? zenTranscript(timeline) : timeline)

  return TurnNavigator(h, { key: `turns-${id}`, props: { turns } })
}

const isLive = (workspace: WorkspaceResult, thread?: ThreadResult) =>
  AsyncResult.isSuccess(workspace) && !workspace.value.preview && !thread?.waiting

const pendingQuestion = (thread: ThreadDetail) =>
  thread.coordinator === undefined ? thread.pendingQuestion : undefined

export const composerThread = (
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
) => {
  const detail = isComposing(workspace, state.composing, state.selected)
    ? undefined
    : openThread(thread, state.selected)

  return detail !== undefined &&
    !detail.starting &&
    isLive(workspace) &&
    pendingQuestion(detail) === undefined
    ? detail
    : undefined
}

const imageControls = (
  workspace: WorkspaceResult,
  thread: ThreadDetail | undefined,
  state: AppModel,
): ImageControls<typeof AppMessage.Type> | undefined => {
  if (
    thread === undefined ||
    thread.starting ||
    !isLive(workspace) ||
    pendingQuestion(thread) !== undefined
  ) {
    return undefined
  }

  const draft = state.drafts[thread.id] ?? blankDraft
  const saving = state.settingsSaves[thread.id]?.saving === true
  const { id } = thread

  return {
    images: draft.images,
    uploadErrors: draft.uploadErrors,
    sending: draft.sending,
    accepting: acceptsImages(thread, draft, saving),
    add: (files) => AppMessage.AddedImages({ id, images: pickedImages(files) }),
    remove: (key) => AppMessage.RemovedImage({ id, key }),
    draggedIn: AppMessage.DraggedFilesIn(),
    draggedOut: AppMessage.DraggedFilesOut(),
  }
}

const threadArea = (
  h: H,
  workspace: WorkspaceResult,
  data: ThreadDetail,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type> | undefined,
  mentions: Mentionable,
  pending: boolean,
  summary: ThreadSummary | undefined,
  retained: boolean,
) => {
  const live = !retained && isLive(workspace)
  const archive = state.archives[data.id] ?? idleArchiveChange

  const slots = composerSlots(h, data, state, mentions.workers, live)

  const question = pendingQuestion(data)
  const stop = state.stops[data.id] ?? idleStop

  if (question !== undefined) {
    return questionArea(h, data, question, live, stop, slots, archive)
  }

  if (retained) {
    return retainedEditor(h, data, state)
  }

  const controls = images && renderDraft(data, state, images, mentions, pending, summary)

  return composer(h, data, controls, slots)
}

const selectedDraft = ({ selected, drafts }: AppModel) =>
  selected === null ? blankDraft : (drafts[selected] ?? blankDraft)

export const canAcknowledge = (state: AppModel, workspace: WorkspaceResult, thread: ThreadResult) =>
  foreground(state) &&
  state.settings === null &&
  AsyncResult.isSuccess(workspace) &&
  !workspace.value.reconnecting &&
  isLive(workspace, thread)

const threadView = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type> | undefined,
  sources: MentionSources,
  summary: ThreadSummary | undefined,
) => {
  const data = openThread(thread, state.selected)
  const pending = pendingMessage(selectedDraft(state), thread.waiting ? undefined : data)

  if (data === undefined) {
    return workspaceNotice(h, workspace, thread, state.selected, pending?.text)
  }

  if (data.starting) {
    return threadStartup(h, data, state.startupRetries, pending, isLive(workspace, thread))
  }

  const covered = coversCoordinator(state.workerPanel, state.overlaidPanel)
  const workers = AsyncResult.isSuccess(workspace) ? workersOf(workspace.value, data) : []
  const mentions = { ...sources, workers }

  const area = threadArea(
    h,
    workspace,
    data,
    state,
    images,
    mentions,
    pending !== undefined,
    summary,
    thread.waiting,
  )

  const markRead = canAcknowledge(state, workspace, thread) && !covered

  const display = state.preferences.workDisplay

  const retry = stopRetry(data, state, {
    editable: images !== undefined,
    pending: pending !== undefined,
  })

  return [
    conversation(h, data, markRead, workers, display, undefined, pending, retry),
    hasMultipleTurns(data.timeline) && h.lazy(turnNavigator, data.timeline, data.id, display),
    area.onMount(InsetTimeline({ pending: pending?.inputId ?? null })),
  ]
}

const homeSheet = (h: H, state: AppModel, listed: string | undefined) => {
  const { background } = state.preferences
  const image = state.backgroundImage
  const home = h.main.class('sheet sheet-home')

  return (
    image === null ? home : home.attr('data-backdrop', '').onMount(paintBackdrop(background, image))
  ).children(
    backdrop(h, background, image),
    newChat(
      h,
      state,
      listed,
      sheetHeader(h, state, { title: 'New chat', summary: undefined, detail: undefined }),
    ),
  )
}

export const sheet = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
  sources: MentionSources,
) => {
  const summary = AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find(({ id }) => id === state.selected)
    : undefined

  if (isComposing(workspace, state.composing, state.selected)) {
    return homeSheet(h, state, summary?.project)
  }

  const detail = openThread(thread, state.selected)
  const current = thread.waiting ? undefined : detail
  const images = imageControls(workspace, current, state)
  const { background } = state.preferences
  const image = state.backgroundImage

  const { area, overlay } = imageDropArea(h, h.main.class('sheet'), {
    images,
    dragging: state.draggingFiles,
    draggedIn: AppMessage.DraggedFilesIn(),
    draggedOut: AppMessage.DraggedFilesOut(),
  })

  return (
    image === null
      ? area
      : area.attr('data-backdrop', 'thread').onMount(paintBackdrop(background, image))
  ).children(
    backdrop(h, background, image),
    sheetHeader(
      h,
      state,
      { title: summary?.title ?? detail?.title ?? 'Harness', summary, detail },
      current !== undefined,
      isLive(workspace, thread),
    ),
    threadView(h, workspace, thread, state, images, sources, summary),
    overlay,
  )
}

const historyKey = (
  thread: ThreadDetail,
  draft: ThreadDraft,
  workers: Mentionable['workers'],
  step: typeof HistoryStep.Type,
) =>
  steppedPrompt(draft, thread, workers, step) === undefined
    ? undefined
    : AppMessage.SteppedPromptHistory({ id: thread.id, step })

const retryActions = (id: ThreadId, draft: ThreadDraft, retry: ReturnType<typeof queuedRetry>) => ({
  retry: retry && AppMessage.RetryQueuedDraft({ id, inputId: retry.inputId }),
  retryCancellation:
    draft.submission?.cancellation === 'Failed'
      ? AppMessage.CancelledDraftRetry({ id, inputId: draft.submission.input.inputId })
      : undefined,
  cancelRetry:
    retry && draft.outbox !== null
      ? AppMessage.CancelledDraftRetry({ id, inputId: retry.inputId })
      : undefined,
})

const renderDraft = (
  thread: ThreadDetail,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type>,
  mentionable: Mentionable,
  pending: boolean,
  summary: ThreadSummary | undefined,
) => {
  const { id, runId } = thread
  const draft = state.drafts[id] ?? blankDraft
  const save = state.settingsSaves[id] ?? idleSettingsSave
  const busy = save.saving || pending
  const retry = queuedRetry(draft, thread, save.saving)
  const context = threadCommandContext(thread, state, summary)
  const { stop, archive } = context
  const stopping = stopBlocksRun(stop, runId)

  return {
    message: draft.message,
    blocked: draftBlocked(draft, busy || thread.status === 'Running'),
    continuation: runContinuation(thread, draft, { saving: busy, stopping }),
    now: state.sidebarNow,
    quota: {
      blocked: busy || stopping || draft.sending,
      preferences: state.preferences.models,
      addAccount: AppMessage.PickedSettingsArea({ area: 'Providers' }),
    },
    sending: draft.sending,
    running: thread.status === 'Running',
    ...retryActions(id, draft, retry),
    stopping,
    picker: state.preferences.models.picker,
    notice:
      outboxNotice(draft, state.manualNavigation) ??
      composerNotice(thread, draft, stop, save.failure, archive.error),
    edit: (message: MessageDraft, caret: Caret, rejected: ReadonlyArray<FileRejection>) =>
      AppMessage.EditedDraft({ id, message, caret, rejected }),
    moved: (caret: Caret) => AppMessage.MovedCaret({ id, caret }),
    drawer: threadDrawer(draft, context, mentionable, state.preferences.skillsInSlashMenu),
    modelMenu: state.modelMenu === id,
    changedModelMenu: (open: boolean) => AppMessage.ChangedModelMenu({ id, open }),
    submit: submitDraft(id),
    stop: runId === undefined ? undefined : () => AppMessage.RequestedStop({ id, runId }),
    keys: {
      escape: escapeMessage(state, thread),
      previous: historyKey(thread, draft, mentionable.workers, 'Previous'),
      next: historyKey(thread, draft, mentionable.workers, 'Next'),
    },
    changedSettingsSave: (change: typeof SettingsSave.Type) =>
      AppMessage.ChangedSettingsSave({ id, ...change }),
    images,
  }
}
