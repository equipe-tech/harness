import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type {
  ThreadDetail,
  ThreadSummary,
  Workspace,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { threadCommandContext, threadDrawer } from './app-commands.ts'
import type { Mentionable, MentionSources } from './app-commands.ts'
import { escapeMessage } from './app-escape.ts'
import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import type { AppModel, Stop } from './app-state.ts'
import { backdrop, paintBackdrop } from './settings/components/Backdrop.ts'
import type { Preferences } from './settings/preferences.ts'
import { pickedImages } from './workspace/attachment-draft.ts'
import { composer, imageDropArea } from './workspace/components/Composer.ts'
import type { ImageControls } from './workspace/components/Composer.ts'
import { conversation } from './workspace/components/Conversation.ts'
import { JumpToLatest } from './workspace/components/JumpToLatest.ts'
import { NewChat } from './workspace/components/NewChat.ts'
import { QuestionCard } from './workspace/components/QuestionCard.ts'
import { threadChangeFailureText, idleArchiveChange } from './workspace/components/ThreadArchive.ts'
import type { ArchiveChange } from './workspace/components/ThreadArchive.ts'
import { idleSettingsSave, settingsFailureText } from './workspace/components/ThreadModelMenu.ts'
import type { SettingsSave } from './workspace/components/ThreadModelMenu.ts'
import { threadOptions } from './workspace/components/ThreadOptions.ts'
import { threadTitleBar } from './workspace/components/ThreadTitleBar.ts'
import { TurnNavigator } from './workspace/components/TurnNavigator.ts'
import { workerBadge, workersOpener, workerTray } from './workspace/components/Workers.ts'
import type { WorkerActions } from './workspace/components/Workers.ts'
import type { Caret } from './workspace/composer-trigger.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { steppedPrompt } from './workspace/prompt-history.ts'
import type { HistoryStep } from './workspace/prompt-history.ts'
import { runContinuation } from './workspace/run-continuation.ts'
import { runNotice } from './workspace/run-notice.ts'
import { blankDraft, draftBlocked } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { archiveState } from './workspace/thread-summary.ts'
import { isAtTimelineEnd } from './workspace/timeline-scroll.ts'
import { hasMultipleTurns, turnPreviews } from './workspace/turns.ts'
import { coversCoordinator, isActiveWorker, workersOf } from './workspace/worker-panel.ts'
import { workspaceNotice } from './workspace/workspace-notice.ts'
import { zenProgress, zenTranscript } from './workspace/zen-timeline.ts'

export const workerActions: WorkerActions<typeof AppMessage.Type> = {
  toggledTray: AppMessage.ToggledWorkerTray(),
  openedWorker: (id) => AppMessage.OpenedWorker({ id }),
  openedOverview: AppMessage.OpenedWorkerOverview(),
  closedTab: AppMessage.ClosedWorkerTab(),
  closedPanel: AppMessage.ClosedWorkerPanel(),
  toggledMaximized: AppMessage.ToggledWorkerPanelSize(),
  startedResize: (x, pointer) => AppMessage.StartedPanelResize({ x, pointer }),
  movedResize: (x, pointer) => AppMessage.MovedPanelResize({ x, pointer }),
  cancelledResize: AppMessage.CancelledPanelResize(),
  nudgedWidth: (steps) => AppMessage.NudgedPanelWidth({ steps }),
}

export type H = Html.H<typeof AppMessage.Type>

const insetTimeline = (area: HTMLElement) => {
  const sheet = area.parentElement
  const timeline = sheet?.querySelector<HTMLElement>(':scope > .timeline')

  const atEnd = timeline !== null && timeline !== undefined && isAtTimelineEnd(timeline)

  sheet?.style.setProperty('--composer-block', `${area.offsetHeight}px`)

  if (atEnd) {
    timeline.scrollTop = timeline.scrollHeight
  }
}

export const InsetTimeline = Mount.make('InsetTimeline', {}, (area: HTMLElement) =>
  typeof ResizeObserver === 'undefined'
    ? Effect.succeed(Component.noop)
    : Effect.acquireRelease(
        Effect.sync(() => {
          const observer = new ResizeObserver(() => insetTimeline(area))

          observer.observe(area)

          return observer
        }),
        (observer) => Effect.sync(() => observer.disconnect()),
      ).pipe(Effect.andThen(Effect.never)),
)

export type WorkspaceResult = AsyncResult.AsyncResult<Workspace, WorkspaceError>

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
    workers && !state.workerPanel.open && workersOpener(h, workerActions),
  )

const newChat = (
  h: H,
  project: string | null,
  start: number,
  { models, skillsInSlashMenu }: Preferences,
) =>
  NewChat(h, {
    key: `new-chat-${start}`,
    props: { project, live: true, models, skillsInSlashMenu },
    onEmit: { Created: ({ id }) => AppMessage.CreatedThread({ id }) },
    fallback: () =>
      h.div
        .class('workspace-notice')
        .attr('role', 'alert')
        .children('Could not open a new chat. Refresh to try again.'),
  })

export const openThread = (thread: ThreadResult, selected: ThreadId | null) =>
  AsyncResult.isSuccess(thread) && thread.value.id === selected ? thread.value : undefined

const noWorkerSlots = { badge: undefined, tray: undefined }

const workerSlots = (h: H, workers: ReadonlyArray<ThreadSummary>, state: AppModel) => {
  if (!workers.some(isActiveWorker)) {
    return noWorkerSlots
  }

  return state.workerPanel.tray
    ? {
        badge: undefined,
        tray: workerTray(h, workers, state.workerPanel, state.sidebarNow, workerActions),
      }
    : { badge: workerBadge(h, workers, workerActions), tray: undefined }
}

const visibleProgress = (thread: ThreadDetail, display: Preferences['workDisplay']) =>
  display === 'Zen'
    ? zenProgress(thread)
    : { sequence: thread.sequence, streamed: thread.streaming?.length ?? 0, notice: null }

const composerSlots = (
  h: H,
  thread: ThreadDetail,
  state: AppModel,
  workers: ReadonlyArray<ThreadSummary>,
) => {
  const { badge, tray } =
    thread.archivedAt === undefined ? workerSlots(h, workers, state) : noWorkerSlots

  const jump = JumpToLatest(h, {
    key: `latest-${thread.id}`,
    props: { progress: visibleProgress(thread, state.preferences.workDisplay) },
  })

  return { above: h.div.class('composer-pills').children(jump, badge), tray }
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
  const { id, runId } = thread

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
          id,
          toolCallId: question.toolCallId,
          questions: question.questions,
          live,
          stoppable: live && runId !== undefined,
          stopping: stopBlocksRun(stop, runId),
        },
        onEmit: {
          RequestedStop: () =>
            runId === undefined ? undefined : AppMessage.RequestedStop({ id, runId }),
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

const isLive = (workspace: WorkspaceResult) =>
  AsyncResult.isSuccess(workspace) && !workspace.value.preview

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

  return detail !== undefined && isLive(workspace) && pendingQuestion(detail) === undefined
    ? detail
    : undefined
}

const acceptsImages = (thread: ThreadDetail, draft: ThreadDraft, saving: boolean) =>
  thread.imageInput === true &&
  thread.coordinator === undefined &&
  thread.status !== 'Waiting' &&
  thread.status !== 'Running' &&
  !draft.sending &&
  !saving

const imageControls = (
  workspace: WorkspaceResult,
  thread: ThreadDetail | undefined,
  state: AppModel,
): ImageControls<typeof AppMessage.Type> | undefined => {
  if (thread === undefined || !isLive(workspace) || pendingQuestion(thread) !== undefined) {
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
  summary: ThreadSummary | undefined,
) => {
  const live = isLive(workspace)
  const archive = state.archives[data.id] ?? idleArchiveChange

  const slots = composerSlots(h, data, state, mentions.workers)

  const question = pendingQuestion(data)
  const stop = state.stops[data.id] ?? idleStop

  if (question !== undefined) {
    return questionArea(h, data, question, live, stop, slots, archive)
  }

  return composer(h, data, images && renderDraft(data, state, images, mentions, summary), slots)
}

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

  if (data === undefined) {
    return workspaceNotice(h, workspace, thread, state.selected)
  }

  const covered = coversCoordinator(state.workerPanel, state.overlaidPanel)
  const workers = AsyncResult.isSuccess(workspace) ? workersOf(workspace.value, data) : []
  const area = threadArea(h, workspace, data, state, images, { ...sources, workers }, summary)

  return [
    conversation(h, data, isLive(workspace) && !covered, workers, state.preferences.workDisplay),
    hasMultipleTurns(data.timeline) &&
      h.lazy(turnNavigator, data.timeline, data.id, state.preferences.workDisplay),
    area.onMount(InsetTimeline()),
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
    sheetHeader(h, state, { title: 'New chat', summary: undefined, detail: undefined }),
    newChat(h, state.chatProject ?? listed ?? null, state.chatStart, state.preferences),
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
  const images = imageControls(workspace, detail, state)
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
      detail !== undefined && AsyncResult.isSuccess(workspace),
      isLive(workspace),
    ),
    threadView(h, workspace, thread, state, images, sources, summary),
    overlay,
  )
}

const draftNotice = (
  thread: ThreadDetail,
  draft: ThreadDraft,
  stop: typeof Stop.Type,
  save: typeof SettingsSave.Type,
  archive: ArchiveChange,
) => {
  if (archive.error !== null) {
    return threadChangeFailureText(archive.error, 'archive')
  }

  return save.failure === null ? runNotice(thread, draft, stop) : settingsFailureText(save.failure)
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

const renderDraft = (
  thread: ThreadDetail,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type>,
  mentionable: Mentionable,
  summary: ThreadSummary | undefined,
) => {
  const { id, runId } = thread
  const draft = state.drafts[id] ?? blankDraft
  const save = state.settingsSaves[id] ?? idleSettingsSave
  const context = threadCommandContext(thread, state, summary)
  const { stop, archive } = context
  const stopping = stopBlocksRun(stop, runId)

  return {
    message: draft.message,
    blocked: draftBlocked(draft, save.saving || thread.status === 'Running'),
    continuation: runContinuation(thread, draft, { saving: save.saving, stopping }),
    sending: draft.sending,
    running: thread.status === 'Running',
    stopping,
    picker: state.preferences.models.picker,
    notice: draftNotice(thread, draft, stop, save, archive),
    edit: (message: MessageDraft, caret: Caret) => AppMessage.EditedDraft({ id, message, caret }),
    moved: (caret: Caret) => AppMessage.MovedCaret({ id, caret }),
    drawer: threadDrawer(draft, context, mentionable, state.preferences.skillsInSlashMenu),
    modelMenu: state.modelMenu === id,
    changedModelMenu: (open: boolean) => AppMessage.ChangedModelMenu({ id, open }),
    submit: () =>
      AppMessage.SubmittedDraft({ id: thread.id, newInputId: InputId.make(crypto.randomUUID()) }),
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
