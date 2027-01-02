import type { ThreadId } from '@harness/contracts/ids'
import type { InheritedConversation } from '@harness/contracts/thread-fork'
import type { ThreadDetail, ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { activitySlots } from './app-activity.ts'
import { chatTimeline } from './app-chat-timeline.ts'
import { namedSources } from './app-commands.ts'
import type { MentionSources } from './app-commands.ts'
import { renderDraft } from './app-draft-controls.ts'
import type { ChatMentions } from './app-draft-controls.ts'
import { editControl } from './app-edit-control.ts'
import type { Triage } from './app-inbox-view.ts'
import { newChat } from './app-new-chat.ts'
import { questionArea } from './app-question.ts'
import { retainedEditor } from './app-retained-thread.ts'
import { sheetHeader } from './app-sheet-header.ts'
import { threadStartup } from './app-startup.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { stopRetry } from './app-stop-retry.ts'
import { threadLinks } from './app-thread-links.ts'
import { canAcknowledge } from './app-thread-read.ts'
import { backdrop, paintBackdrop } from './settings/components/Backdrop.ts'
import type { Preferences } from './settings/preferences.ts'
import { glassEnabled } from './settings/window-appearance.ts'
import { pickedImages } from './workspace/attachment-draft.ts'
import { composer, imageDropArea } from './workspace/components/Composer.ts'
import type { ImageControls } from './workspace/components/Composer.ts'
import { disabledComposer, startingChatView } from './workspace/components/DisabledComposer.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { JumpToLatest } from './workspace/components/JumpToLatest.ts'
import { JumpToQuestion } from './workspace/components/JumpToQuestion.ts'
import { PassageAction } from './workspace/components/PassageAction.ts'
import { memberRoom } from './workspace/components/RoomOpener.ts'
import { TurnNavigator } from './workspace/components/TurnNavigator.ts'
import { unrecordedStopText } from './workspace/run-stop.ts'
import type { PartialThread } from './workspace/services/thread-frames.ts'
import type { WatchedWorkspace } from './workspace/services/WorkspaceClient.ts'
import { hostsSideChats } from './workspace/side-chats.ts'
import { openedInput, sendingInput, startupBranch } from './workspace/starting-chat.ts'
import { acceptsImages, blankDraft, pendingMessage } from './workspace/thread-draft.ts'
import { forkPending, hostsForks } from './workspace/thread-forks.ts'
import { isSideChat, isWorker } from './workspace/thread-summary.ts'
import { turnQuestions } from './workspace/turn-questions.ts'
import { hasMultipleTurns, turnPreviews } from './workspace/turns.ts'
import { coversCoordinator } from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'
import { workspaceNotice } from './workspace/workspace-notice.ts'
import { zenProgress, zenTranscript } from './workspace/zen-timeline.ts'

export type H = Html.H<typeof AppMessage.Type>

export type WorkspaceResult = AsyncResult.AsyncResult<typeof WatchedWorkspace.Type, WorkspaceError>

type DisplayedThread = typeof PartialThread.Type

export type ChatSources = MentionSources & {
  readonly inherited?: AsyncResult.AsyncResult<InheritedConversation, WorkspaceError>
}

export type ThreadResult = AsyncResult.AsyncResult<DisplayedThread, WorkspaceError>

export type AppScope = {
  readonly model: AppModel
  readonly props: { readonly selected: AppModel['selected'] }
  readonly queries: {
    readonly workspace: WorkspaceResult
    readonly thread: ThreadResult
    readonly sideChat?: ThreadResult
  }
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

const turnNavigator = (
  h: H,
  timeline: ThreadDetail['timeline'],
  id: ThreadId,
  display: Preferences['workDisplay'],
) => {
  const turns = turnPreviews(display === 'Zen' ? zenTranscript(timeline) : timeline)

  return TurnNavigator(h, { key: `turns-${id}`, props: { turns } })
}

const questionPill = (
  h: H,
  timeline: ThreadDetail['timeline'],
  id: ThreadId,
  display: Preferences['workDisplay'],
) => {
  const questions = turnQuestions(display === 'Zen' ? zenTranscript(timeline) : timeline)

  return JumpToQuestion(h, { key: `question-${id}`, props: { questions } })
}

const isLive = (workspace: WorkspaceResult, thread?: ThreadResult) =>
  AsyncResult.isSuccess(workspace) && !workspace.value.preview && !thread?.waiting

export const pendingQuestion = (thread: ThreadDetail) =>
  isWorker(thread) ? undefined : thread.pendingQuestion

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

export const imageControls = (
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
    draggedIn: AppMessage.DraggedFilesIn({ id }),
  }
}

const threadArea = (
  h: H,
  workspace: WorkspaceResult,
  data: ThreadDetail,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type> | undefined,
  mentions: ChatMentions,
  pending: boolean,
  summary: ThreadSummary | undefined,
  retained: boolean,
  next: string | undefined,
) => {
  const live = !retained && isLive(workspace)
  const slots = composerSlots(h, data, state, mentions.workers, live)

  const question = pendingQuestion(data)

  if (question !== undefined) {
    return questionArea(h, data, summary, question, live, state, slots, next)
  }

  if (retained) {
    return retainedEditor(h, data, state, mentions.scope)
  }

  const controls = images && renderDraft(data, state, images, mentions, pending, summary, workspace)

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

const openingView = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  { selected, starting }: AppModel,
  pending: ReturnType<typeof shownPending>,
  summary: ThreadSummary | undefined,
) =>
  pending !== undefined &&
  starting?.request.inputId === pending.inputId &&
  !AsyncResult.isFailure(thread)
    ? startingChatView(h, pending.text, starting)
    : [
        workspaceNotice(h, workspace, thread, selected, pending?.text),
        summary && disabledComposer(h, summary),
      ]

const forkControl = (thread: ThreadDetail, state: AppModel, workspace: WorkspaceResult) => {
  if (!hostsForks(thread, state.archives[thread.id])) {
    return undefined
  }

  return connectedWorkspace(workspace) && !forkPending(state.forks[thread.id]) ? 'Ready' : 'Busy'
}

const loadedInheritance = (inherited: ChatSources['inherited']) =>
  inherited && Option.getOrUndefined(AsyncResult.value(inherited))

export const chatView = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type> | undefined,
  { inherited, ...sources }: ChatSources,
  summary: ThreadSummary | undefined,
  next: string | undefined,
) => {
  const data = openThread(thread, state.selected)
  const pending = shownPending(state, thread, data)

  if (data === undefined) {
    return openingView(h, workspace, thread, state, pending, summary)
  }

  if (data.starting) {
    const branch = startupBranch(data, state.starting)

    return [
      threadStartup(h, data, state.startupRetries, pending, isLive(workspace, thread)),
      disabledComposer(h, { ...data, ...(branch !== undefined && { branch }) }),
    ]
  }

  const side = isSideChat(data)
  const covered = !side && coversCoordinator(state.workerPanel, state.overlaidPanel)

  const mentions = {
    ...sources,
    ...namedSources(workspace, data, state),
    connected: connectedWorkspace(workspace) !== undefined,
  }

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
  const retained = thread.waiting

  return [
    chatTimeline(h, data, {
      markRead,
      workers,
      display,
      links,
      summary,
      retained,
      pending,
      retry,
      fork: forkControl(data, state, workspace),
      edit: editControl(data, state, workspace, retained),
      inherited: loadedInheritance(inherited),
    }),
    !side && turnRail(h, data, display),
    !data.incomplete && h.lazy(questionPill, data.timeline, data.id, display),
    area.key('chat-area').onMount(InsetTimeline({ pending: pending?.inputId ?? null })),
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

  const home = h.main
    .class('sheet sheet-home')
    .attr('data-sent', sendingInput(state.starting, state.creating))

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

const parentFocused = AppMessage.FocusedChat({ composer: 'Parent' })

const passageAction = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadDetail | undefined,
  state: AppModel,
) =>
  thread !== undefined &&
  connectedWorkspace(workspace) !== undefined &&
  hostsSideChats(thread, state.archives[thread.id]) &&
  PassageAction(h, {
    key: `passage-${thread.id}`,
    props: { thread: thread.id },
    onEmit: {
      Asked: ({ thread: parent, passage }) =>
        AppMessage.RequestedSideChat({ parent, quote: passage }),
    },
  })

const arrives = ({ arrival, inboxOpen }: AppModel) => arrival !== null && !inboxOpen

export const usesGlass = ({ preferences, systemDark }: AppModel) =>
  glassEnabled(preferences.theme.toLowerCase(), preferences.windowOpacity, systemDark ?? true)

const threadWallpaper = (state: AppModel) => (usesGlass(state) ? null : state.backgroundImage)

const parentSheet = (h: H, { workerPanel, starting, selected }: AppModel) => {
  const main = h.main.class('sheet').attr('data-sent', openedInput(starting, selected))

  return workerPanel.composer !== 'Parent'
    ? main.on('focusin', parentFocused).on('pointerdown', parentFocused)
    : main
}

export const chatDrop = (
  { draggingFiles }: AppModel,
  id: ThreadId | null,
  images: ImageControls<typeof AppMessage.Type> | undefined,
) => ({
  images,
  dragging: draggingFiles !== null && draggingFiles === id,
  draggedOut: AppMessage.DraggedFilesOut(),
})

const listedSummary = (workspace: WorkspaceResult, id: ThreadId | null) =>
  AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find((thread) => thread.id === id)
    : undefined

export const sheet = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
  sources: ChatSources,
  triage: Triage,
) => {
  const summary = listedSummary(workspace, state.selected)

  if (isComposing(workspace, state.composing, state.selected)) {
    return homeSheet(h, state, summary?.project, workspace)
  }

  const detail = openThread(thread, state.selected)
  const current = thread.waiting ? undefined : detail
  const images = imageControls(workspace, current, state)
  const { background } = state.preferences

  const image = threadWallpaper(state)

  const { area, overlay } = imageDropArea(
    h,
    parentSheet(h, state),
    chatDrop(state, state.selected, images),
  )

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
        room: AsyncResult.isSuccess(workspace)
          ? memberRoom(workspace.value.rooms, summary, state)
          : undefined,
        pullRequest: titledPullRequest(state, summary ?? detail),
      },
      current !== undefined,
      isLive(workspace, thread),
      triage.controls,
    ),
    chatView(h, workspace, thread, state, images, sources, summary, triage.next),
    passageAction(h, workspace, current, state),
    overlay,
  )
}
