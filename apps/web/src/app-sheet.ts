import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { activitySlots } from './app-activity.ts'
import { namedSources, threadCommandContext, threadDrawer } from './app-commands.ts'
import type { Mentionable, MentionSources } from './app-commands.ts'
import { escapeMessage } from './app-escape.ts'
import type { Triage } from './app-inbox-view.ts'
import { newChat } from './app-new-chat.ts'
import { retainedEditor } from './app-retained-thread.ts'
import { sheetHeader } from './app-sheet-header.ts'
import { threadStartup } from './app-startup.ts'
import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { enterDraft, stopRetry, submitDraft } from './app-stop-retry.ts'
import { threadLinks } from './app-thread-links.ts'
import { canAcknowledge } from './app-thread-read.ts'
import { backdrop, paintBackdrop } from './settings/components/Backdrop.ts'
import type { Preferences } from './settings/preferences.ts'
import { glassEnabled } from './settings/window-appearance.ts'
import type { FileRejection } from './workspace/attachment-draft.ts'
import { pickedImages } from './workspace/attachment-draft.ts'
import { composer, imageDropArea } from './workspace/components/Composer.ts'
import type { ImageControls } from './workspace/components/Composer.ts'
import { pendingContext, threadContext } from './workspace/components/ComposerContext.ts'
import { shownRow } from './workspace/components/ComposerDrawer.ts'
import { conversation } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { JumpToLatest } from './workspace/components/JumpToLatest.ts'
import { QuestionCard } from './workspace/components/QuestionCard.ts'
import { threadChangeFailureText, idleArchiveChange } from './workspace/components/ThreadArchive.ts'
import { idleSettingsSave } from './workspace/components/ThreadModelMenu.ts'
import type { SettingsSave } from './workspace/components/ThreadModelMenu.ts'
import { TurnNavigator } from './workspace/components/TurnNavigator.ts'
import type { Caret } from './workspace/composer-trigger.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { threadModelLabel } from './workspace/model-menu.ts'
import { steppedPrompt } from './workspace/prompt-history.ts'
import type { HistoryStep } from './workspace/prompt-history.ts'
import { runContinuation } from './workspace/run-continuation.ts'
import { composerNotice, outboxNotice, runNotice } from './workspace/run-notice.ts'
import { unrecordedStopText } from './workspace/run-stop.ts'
import type { PartialThread } from './workspace/services/thread-frames.ts'
import type { WatchedWorkspace } from './workspace/services/WorkspaceClient.ts'
import {
  acceptsImages,
  blankDraft,
  draftBlocked,
  pendingMessage,
  queuedRetry,
} from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { isRunning } from './workspace/thread-summary.ts'
import { hasMultipleTurns, turnPreviews } from './workspace/turns.ts'
import { coversCoordinator } from './workspace/worker-panel.ts'
import { workspaceNotice } from './workspace/workspace-notice.ts'
import { zenProgress, zenTranscript } from './workspace/zen-timeline.ts'

export type H = Html.H<typeof AppMessage.Type>

export type WorkspaceResult = AsyncResult.AsyncResult<typeof WatchedWorkspace.Type, WorkspaceError>

type DisplayedThread = typeof PartialThread.Type

export type ThreadResult = AsyncResult.AsyncResult<DisplayedThread, WorkspaceError>

export type AppScope = {
  readonly model: AppModel
  readonly props: { readonly selected: AppModel['selected'] }
  readonly queries: { readonly workspace: WorkspaceResult; readonly thread: ThreadResult }
}

export const isComposing = (
  workspace: WorkspaceResult,
  composing: boolean,
  selected: ThreadId | null,
) =>
  AsyncResult.isSuccess(workspace) && !workspace.value.preview && (composing || selected === null)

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
  const { pullRequest, badge, commands, tray } = activitySlots(h, thread, workers, state, live)

  const jump = JumpToLatest(h, {
    key: `latest-${thread.id}`,
    props: { progress: visibleProgress(thread, state.preferences.workDisplay) },
  })

  return { above: h.div.class('composer-pills').children(jump, pullRequest, badge, commands), tray }
}

const questionArea = (
  h: H,
  thread: ThreadDetail,
  question: NonNullable<ThreadDetail['pendingQuestion']>,
  live: boolean,
  state: AppModel,
  slots: ReturnType<typeof composerSlots>,
  next: string | undefined,
) => {
  const { toolCallId } = question
  const archive = state.archives[thread.id] ?? idleArchiveChange
  const kept = state.answerDrafts[thread.id]

  const notice =
    archive.error === null
      ? runNotice(thread, blankDraft, state.stops[thread.id] ?? idleStop)
      : threadChangeFailureText(archive.error, 'archive')

  return h.section
    .class('composer-area')
    .attr('aria-label', question.questions.length === 1 ? 'Question' : 'Questions')
    .children(
      slots.above,
      slots.tray,
      notice !== undefined && h.p.class('composer-notice').attr('role', 'alert').children(notice),
      QuestionCard(h, {
        key: `${thread.id}-${toolCallId}`,
        props: {
          id: thread.id,
          toolCallId,
          questions: question.questions,
          live,
          ...(kept?.toolCallId === toolCallId && { saved: kept.draft }),
          ...(next !== undefined && { next }),
          ...(state.arrival === 'Question' && { arrived: true }),
        },
        onEmit: {
          Edited: ({ draft }) => AppMessage.EditedAnswer({ id: thread.id, toolCallId, draft }),
          Submitted: ({ inputId }) =>
            AppMessage.SubmittedAnswer({ id: thread.id, toolCallId, inputId }),
          Settled: ({ accepted }) =>
            AppMessage.SettledAnswer({ id: thread.id, toolCallId, accepted }),
        },
      }),
      threadContext(h, thread, threadModelLabel(h, thread)),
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

const editableThread = (workspace: WorkspaceResult, thread: ThreadDetail | undefined) =>
  thread !== undefined &&
  !thread.starting &&
  isLive(workspace) &&
  pendingQuestion(thread) === undefined
    ? thread
    : undefined

export const composerThread = (
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
) => {
  const detail = isComposing(workspace, state.composing, state.selected)
    ? undefined
    : openThread(thread, state.selected)

  return editableThread(workspace, detail)
}

const imageControls = (
  workspace: WorkspaceResult,
  detail: ThreadDetail | undefined,
  state: AppModel,
): ImageControls<typeof AppMessage.Type> | undefined => {
  const thread = editableThread(workspace, detail)

  if (thread === undefined) {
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
  next: string | undefined,
) => {
  const live = !retained && isLive(workspace)
  const slots = composerSlots(h, data, state, mentions.workers, live)

  const question = pendingQuestion(data)

  if (question !== undefined) {
    return questionArea(h, data, question, live, state, slots, next)
  }

  if (retained) {
    return retainedEditor(h, data, state, mentions.scope)
  }

  const controls = images && renderDraft(data, state, images, mentions, pending, summary)

  return composer(h, data, controls, slots)
}

const selectedDraft = ({ selected, drafts }: AppModel) =>
  selected === null ? blankDraft : (drafts[selected] ?? blankDraft)

const shownPending = (state: AppModel, { waiting }: ThreadResult, data?: DisplayedThread) =>
  pendingMessage(selectedDraft(state), waiting && !data?.incomplete ? undefined : data)

const turnRail = (h: H, data: DisplayedThread, display: Preferences['workDisplay']) =>
  !data.incomplete &&
  hasMultipleTurns(data.timeline) &&
  h.lazy(turnNavigator, data.timeline, data.id, display)

const threadView = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type> | undefined,
  sources: MentionSources,
  summary: ThreadSummary | undefined,
  next: string | undefined,
) => {
  const data = openThread(thread, state.selected)
  const pending = shownPending(state, thread, data)

  if (data === undefined) {
    return [
      workspaceNotice(h, workspace, thread, state.selected, pending?.text),
      pendingContext(h, summary),
    ]
  }

  if (data.starting) {
    return [
      threadStartup(h, data, state.startupRetries, pending, isLive(workspace, thread)),
      pendingContext(h, data),
    ]
  }

  const covered = coversCoordinator(state.workerPanel, state.overlaidPanel)
  const mentions = { ...sources, ...namedSources(workspace, data, state) }
  const { workers } = mentions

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
    next,
  )

  const markRead = canAcknowledge(state, workspace, thread) && !covered

  const display = state.preferences.workDisplay

  const retry = stopRetry(data, state, {
    editable: images !== undefined,
    pending: pending !== undefined,
  })

  const links = threadLinks(workspace, state, data.id)
  const options = { pending, retry, links, summary, retained: thread.waiting }

  return [
    conversation(h, data, markRead, workers, display, options),
    turnRail(h, data, display),
    area.onMount(InsetTimeline({ pending: pending?.inputId ?? null })),
  ]
}

const homeSheet = (
  h: H,
  state: AppModel,
  listed: string | undefined,
  workspace: WorkspaceResult,
) => {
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
      workspace,
    ),
  )
}

const titledPullRequest = (state: AppModel, thread: ThreadDetail | ThreadSummary | undefined) => {
  const badge =
    thread === undefined || thread.coordinator !== undefined
      ? undefined
      : state.pullRequestBadges[thread.id]

  return badge && { badge, opened: AppMessage.OpenedWorkerOverview() }
}

const arrives = ({ arrival, inboxOpen }: AppModel) => arrival !== null && !inboxOpen

export const usesGlass = ({ preferences, systemDark }: AppModel) =>
  glassEnabled(preferences.theme.toLowerCase(), preferences.windowOpacity, systemDark ?? true)

const threadWallpaper = (state: AppModel) => (usesGlass(state) ? null : state.backgroundImage)

export const sheet = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
  sources: MentionSources,
  triage: Triage,
) => {
  const summary = AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find(({ id }) => id === state.selected)
    : undefined

  if (isComposing(workspace, state.composing, state.selected)) {
    return homeSheet(h, state, summary?.project, workspace)
  }

  const detail = openThread(thread, state.selected)
  const current = thread.waiting ? undefined : detail
  const images = imageControls(workspace, current, state)
  const { background } = state.preferences

  const image = threadWallpaper(state)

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
      {
        title: summary?.title ?? detail?.title,
        arrived: arrives(state),
        summary,
        detail,
        pullRequest: titledPullRequest(state, summary ?? detail),
      },
      current !== undefined,
      isLive(workspace, thread),
      triage.controls,
    ),
    threadView(h, workspace, thread, state, images, sources, summary, triage.next),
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
  const { recovery, notice } = composerNotice(thread, draft, stop, save.failure, archive.error)
  const drawer = threadDrawer(draft, context, mentionable, state.preferences.skillsInSlashMenu)

  return {
    message: draft.message,
    blocked: draftBlocked(draft, busy || isRunning(thread)),
    continuation: runContinuation(thread, draft, { saving: busy, stopping }),
    now: state.sidebarNow,
    quota: {
      blocked: busy || stopping || draft.sending,
      preferences: state.preferences.models,
      addAccount: AppMessage.PickedSettingsArea({ area: 'Providers' }),
    },
    sending: draft.sending,
    running: isRunning(thread),
    ...retryActions(id, draft, retry),
    recovery,
    stopping,
    picker: state.preferences.models.picker,
    notice: outboxNotice(draft, state.manualNavigation) ?? notice,
    edit: (message: MessageDraft, caret: Caret, rejected: ReadonlyArray<FileRejection>) =>
      AppMessage.EditedDraft({ id, message, caret, rejected }),
    moved: (caret: Caret) => AppMessage.MovedCaret({ id, caret }),
    drawer,
    modelMenu: state.modelMenu === id,
    changedModelMenu: (open: boolean) => AppMessage.ChangedModelMenu({ id, open }),
    entered: enterDraft(id, shownRow(drawer)),
    submit: submitDraft(id),
    stop: runId === undefined ? undefined : () => AppMessage.RequestedStop({ id, runId }),
    keys: {
      escape: escapeMessage(state, thread),
      previous: historyKey(thread, draft, mentionable.workers, 'Previous'),
      next: historyKey(thread, draft, mentionable.workers, 'Next'),
    },
    mentionScope: mentionable.scope,
    changedSettingsSave: (change: typeof SettingsSave.Type) =>
      AppMessage.ChangedSettingsSave({ id, ...change }),
    images,
  }
}
