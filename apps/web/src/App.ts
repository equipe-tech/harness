import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'
import { Html, HtmlSubscription } from 'effect/ui/html'

import { resizer } from '#components/Resizer'
import { styleLength } from '#components/StyleLength'

import { isComposing, openThread, sheet, workerActions } from './app-sheet.ts'
import type { H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage, AppModel, idleStop } from './app-state.ts'
import { GetThread } from './queries/GetThread.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { uploadedImages } from './workspace/attachment-draft.ts'
import {
  CancelThreadRun,
  SendThreadInput,
  UploadAttachments,
} from './workspace/components/Composer.ts'
import { isWorker, sidebar, sidebarTime } from './workspace/components/Sidebar.ts'
import { workerPanel } from './workspace/components/Workers.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import {
  cancelledRailResize,
  endedRailResize,
  movedRailResize,
  nudgedRail,
  openRail,
  railLimits,
  shownRail,
  startedRailResize,
  toggledRail,
} from './workspace/sidebar-rail.ts'
import type { SidebarRail } from './workspace/sidebar-rail.ts'
import {
  blankDraft,
  draftBlocked,
  editedText,
  removedImage,
  updateDraft,
} from './workspace/thread-draft.ts'
import { ownsDrag } from './workspace/width-drag.ts'
import {
  cancelledResize,
  closedPanel,
  closedWorkerPanel,
  endedResize,
  movedResize,
  nudgedWidth,
  openedOverview,
  openedWorker,
  overlaidPanelQuery,
  shownWorker,
  startedResize,
  workersOf,
} from './workspace/worker-panel.ts'

export class RememberThread extends Command.Service<RememberThread>()('workspace/RememberThread', {
  args: { id: ThreadId },
  success: Schema.Void,
}) {}

const selectedId = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  selected: ThreadId | null,
  initial: ThreadId | null,
) =>
  AsyncResult.isSuccess(workspace)
    ? (selected ??
      workspace.value.threads.find(({ id }) => id === initial)?.id ??
      workspace.value.threads.find((thread) => !isWorker(thread))?.id)
    : undefined

const workspaceQueries = {
  workspace: { query: WatchWorkspace, args: () => ({}) },
  thread: {
    query: GetThread,
    dropPrevious: true as const,
    args: ({
      model,
      props,
      queries,
    }: {
      readonly model: AppModel
      readonly props: { readonly selected: ThreadId | null }
      readonly queries: { readonly workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError> }
    }) => {
      const id = selectedId(queries.workspace, model.selected, props.selected)

      return id !== undefined &&
        AsyncResult.isSuccess(queries.workspace) &&
        !isComposing(queries.workspace, model.composing, id)
        ? { id, preview: queries.workspace.value.preview }
        : undefined
    },
  },
  worker: {
    query: GetThread,
    dropPrevious: true as const,
    args: ({
      model,
      props,
      queries,
    }: {
      readonly model: AppModel
      readonly props: { readonly selected: ThreadId | null }
      readonly queries: { readonly workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError> }
    }) => {
      const id = shownWorker(model.workerPanel)
      const workspace = queries.workspace

      if (id === null || !AsyncResult.isSuccess(workspace)) {
        return undefined
      }

      const coordinator = selectedId(workspace, model.selected, props.selected)
      const worker = workspace.value.threads.find((thread) => thread.id === id)

      return worker?.coordinator !== undefined && worker.coordinator === coordinator
        ? { id, preview: workspace.value.preview }
        : undefined
    },
  },
}

const liveSidebar = (
  workspace: Workspace,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
  selected: ThreadId | null,
): Workspace => {
  if (!AsyncResult.isSuccess(thread) || thread.value.id !== selected) {
    return workspace
  }

  const { id, status, lastActivityAt } = thread.value

  return {
    ...workspace,
    threads: workspace.threads.map((entry) =>
      entry.id === id ? { ...entry, status, lastActivityAt } : entry,
    ),
  }
}

export const AppNoDeps = Html.component({
  name: 'App',
  props: Schema.Struct({ selected: Schema.NullOr(ThreadId) }),
  model: AppModel,
  message: AppMessage,
  queries: workspaceQueries,
}).make({
  init: () => ({
    view: 'Threads',
    sidebarNow: null,
    selected: null,
    collapsed: [],
    search: null,
    panelOpen: false,
    composing: false,
    drafts: {},
    stops: {},
    settingsSaves: {},
    workerPanel: closedWorkerPanel,
    overlaidPanel: false,
    rail: openRail,
  }),
  update: {
    PickedThread: ($, { id }) =>
      $.evolve({
        selected: id,
        panelOpen: false,
        composing: false,
        workerPanel: closedPanel,
      }).run(RememberThread.make({ id }).pipe(Command.asNoop)),
    StartedChat: ($) =>
      $.evolve({ composing: true, panelOpen: false, search: null, workerPanel: closedPanel }),
    CreatedThread: ($, { id }) =>
      $.evolve({ selected: id, composing: false, workerPanel: closedPanel }).run(
        RememberThread.make({ id }).pipe(Command.asNoop),
      ),
    SwitchedView: ($, { view }) => $.evolve({ view, search: null }),
    UpdatedSidebarTime: ($, { now }) => $.evolve({ sidebarNow: now }),
    ToggledProject: ($, { project }) =>
      $.evolve({
        collapsed: (current) =>
          current.includes(project)
            ? current.filter((item) => item !== project)
            : [...current, project],
      }),
    ToggledSearch: ($) =>
      $.model.search === null
        ? $.evolve({ search: '', panelOpen: true, rail: shownRail })
        : $.evolve({ search: null, panelOpen: true }),
    ChangedSearch: ($, { text }) => $.evolve({ search: text }),
    ToggledSidebar: ($) => $.evolve({ panelOpen: (value) => !value }),
    ClosedSidebar: ($) => $.evolve({ panelOpen: false }),
    PressedEscape: ($) => $.evolve({ search: null, panelOpen: false }),
    EditedDraft: ($, { id, text }) =>
      $.evolve({ drafts: (drafts) => updateDraft(drafts, id, (draft) => editedText(draft, text)) }),
    PickedAttachments: ($, { id, files }) => {
      const draft = $.model.drafts[id] ?? blankDraft

      if (draft.sending || draft.uploading) {
        return $.model
      }

      return $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, uploading: true, uploadError: null } }),
      }).run(
        UploadAttachments.make({ files }).pipe(
          Command.match({
            onSuccess: (attachments) => AppMessage.UploadedAttachments({ id, attachments }),
            onFailure: ({ reason }) => AppMessage.FailedAttachments({ id, reason }),
          }),
        ),
      )
    },
    UploadedAttachments: ($, { id, attachments }) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => ({ ...draft, ...uploadedImages(draft, attachments) })),
      }),
    FailedAttachments: ($, { id, reason }) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => ({ ...draft, uploading: false, uploadError: reason })),
      }),
    RemovedAttachment: ($, { id, attachmentId }) =>
      $.evolve({
        drafts: (drafts) => updateDraft(drafts, id, (draft) => removedImage(draft, attachmentId)),
      }),
    SubmittedDraft: ($, { id, newInputId }) => {
      const draft = $.model.drafts[id] ?? blankDraft
      const thread = $.queries.thread
      const running = AsyncResult.isSuccess(thread) && thread.value.status === 'Running'

      if (draftBlocked(draft, running || $.model.settingsSaves[id]?.saving === true)) {
        return $.model
      }

      const inputId = draft.inputId ?? newInputId

      return $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, () => ({
            ...draft,
            inputId,
            sending: true,
            error: null,
            uploadError: null,
          })),
        stops: (stops) => ({ ...stops, [id]: idleStop }),
      }).run(
        SendThreadInput.make({
          id,
          inputId,
          text: draft.text.trim(),
          ...(draft.attachments.length > 0 && {
            attachmentIds: draft.attachments.map((attachment) => attachment.id),
          }),
        }).pipe(
          Command.match({
            onSuccess: () => AppMessage.AcceptedDraft({ id, inputId }),
            onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
          }),
        ),
      )
    },
    AcceptedDraft: ($, { id, inputId }) =>
      $.evolve({
        drafts: (drafts) =>
          drafts[id]?.inputId === inputId ? { ...drafts, [id]: blankDraft } : drafts,
      }),
    RejectedDraft: ($, { id, inputId, reason }) =>
      $.evolve({
        drafts: (drafts) => {
          const draft = drafts[id]

          return draft?.inputId === inputId
            ? { ...drafts, [id]: { ...draft, sending: false, error: reason } }
            : drafts
        },
      }),
    RequestedStop: ($, { id, runId }) =>
      $.model.stops[id]?.sending === true
        ? $.model
        : $.evolve({
            drafts: (drafts) => {
              const draft = drafts[id]

              return draft === undefined ? drafts : { ...drafts, [id]: { ...draft, error: null } }
            },
            stops: (stops) => ({ ...stops, [id]: { runId, sending: true, error: null } }),
          }).run(
            CancelThreadRun.make({ id, runId }).pipe(
              Command.match({
                onSuccess: () => AppMessage.StoppedRun({ id, runId }),
                onFailure: ({ reason }) => AppMessage.FailedStop({ id, runId, reason }),
              }),
            ),
          ),
    StoppedRun: ($, { id, runId }) =>
      $.evolve({
        stops: (stops) => (stops[id]?.runId === runId ? { ...stops, [id]: idleStop } : stops),
      }),
    FailedStop: ($, { id, runId, reason }) =>
      $.evolve({
        stops: (stops) =>
          stops[id]?.runId === runId
            ? { ...stops, [id]: { runId, sending: false, error: reason } }
            : stops,
      }),
    ChangedSettingsSave: ($, { id, saving, failure }) =>
      $.evolve({ settingsSaves: (saves) => ({ ...saves, [id]: { saving, failure } }) }),
    ToggledWorkerTray: ($) =>
      $.evolve({ workerPanel: (panel) => ({ ...panel, tray: !panel.tray }) }),
    OpenedWorker: ($, { id }) => $.evolve({ workerPanel: (panel) => openedWorker(panel, id) }),
    OpenedWorkerOverview: ($) => $.evolve({ workerPanel: openedOverview }),
    ToggledWorkerPanelSize: ($) =>
      $.evolve({
        workerPanel: (panel) => ({ ...panel, resize: null, maximized: !panel.maximized }),
      }),
    ClosedWorkerPanel: ($) =>
      $.evolve({ workerPanel: (panel) => ({ ...closedPanel(panel), tray: panel.tray }) }),
    StartedPanelResize: ($, { x, pointer }) =>
      $.evolve({ workerPanel: (panel) => startedResize(panel, x, pointer) }),
    MovedPanelResize: ($, { x, pointer }) =>
      $.evolve({ workerPanel: (panel) => movedResize(panel, x, pointer) }),
    CancelledPanelResize: ($) => $.evolve({ workerPanel: cancelledResize }),
    NudgedPanelWidth: ($, { steps }) =>
      $.evolve({ workerPanel: (panel) => nudgedWidth(panel, steps) }),
    ToggledRail: ($) => $.evolve({ rail: toggledRail }),
    StartedRailResize: ($, { x, pointer }) =>
      $.evolve({ rail: (rail) => startedRailResize(rail, x, pointer) }),
    MovedRailResize: ($, { x, pointer }) =>
      $.evolve({ rail: (rail) => movedRailResize(rail, x, pointer) }),
    CancelledRailResize: ($) => $.evolve({ rail: cancelledRailResize }),
    NudgedRailWidth: ($, { steps }) => $.evolve({ rail: (rail) => nudgedRail(rail, steps) }),
    ChangedPanelOverlay: ($, { overlaid }) => $.evolve({ overlaidPanel: overlaid }),
    ReleasedPointer: ($, { pointer }) =>
      $.evolve({
        workerPanel: (panel) => (ownsDrag(panel.resize, pointer) ? endedResize(panel) : panel),
        rail: (rail) => (ownsDrag(rail.resize, pointer) ? endedRailResize(rail) : rail),
      }),
    CancelledPointer: ($, { pointer }) =>
      $.evolve({
        workerPanel: (panel) => (ownsDrag(panel.resize, pointer) ? cancelledResize(panel) : panel),
        rail: (rail) => (ownsDrag(rail.resize, pointer) ? cancelledRailResize(rail) : rail),
      }),
  },
  subscriptions: ({ model, queries }) => [
    AsyncResult.isSuccess(queries.workspace) &&
      Subscription.make(
        'sidebar-clock',
        Stream.map(sidebarTime, (now) => AppMessage.UpdatedSidebarTime({ now })),
      ),
    HtmlSubscription.shortcuts([
      { key: 'k', mod: true, whileTyping: true, message: AppMessage.ToggledSearch() },
      { key: 'n', mod: true, whileTyping: true, message: AppMessage.StartedChat() },
      ...(model.search !== null || model.panelOpen
        ? [{ key: 'Escape', whileTyping: true, message: AppMessage.PressedEscape() }]
        : []),
    ]),
    HtmlSubscription.onMediaQuery(overlaidPanelQuery, (overlaid) =>
      AppMessage.ChangedPanelOverlay({ overlaid }),
    ),
    HtmlSubscription.onDocument('pointerup', ({ pointerId }) =>
      AppMessage.ReleasedPointer({ pointer: pointerId }),
    ),
    HtmlSubscription.onDocument('pointercancel', ({ pointerId }) =>
      AppMessage.CancelledPointer({ pointer: pointerId }),
    ),
  ],
  view: (h, model) => {
    const { workspace, thread } = h.queries
    const currentId = selectedId(workspace, model.selected, h.props.selected) ?? null
    const state = { ...model, selected: currentId }
    const dock = workerDock(h, workspace, thread, h.queries.worker, state)
    const maximized = dock !== undefined && model.workerPanel.maximized

    return h.div
      .class(...shellClass(dock !== undefined, model))
      .onMount(RailWidth({ width: model.rail.width }))
      .children(
        AsyncResult.isSuccess(workspace) &&
          sidebar(
            h,
            liveSidebar(workspace.value, thread, currentId),
            isComposing(workspace, state.composing, state.selected)
              ? { ...state, selected: null }
              : state,
            {
              pickedThread: (id) => AppMessage.PickedThread({ id }),
              switchedView: (view) => AppMessage.SwitchedView({ view }),
              toggledProject: (project) => AppMessage.ToggledProject({ project }),
              changedSearch: (text) => AppMessage.ChangedSearch({ text }),
              toggledSearch: AppMessage.ToggledSearch(),
              closedSidebar: AppMessage.ClosedSidebar(),
              startedChat: !workspace.value.preview && AppMessage.StartedChat(),
            },
          ),
        model.panelOpen &&
          h.button
            .class('sidebar-scrim')
            .attrs({ type: 'button', tabindex: '-1', 'aria-label': 'Dismiss sidebar' })
            .on('click', AppMessage.ClosedSidebar()),
        AsyncResult.isSuccess(workspace) && railResizer(h, model.rail),
        sheet(h, workspace, thread, state).attr('hidden', maximized ? '' : undefined),
        dock,
      )
  },
})

const shellClass = (docked: boolean, { workerPanel, rail }: AppModel) => [
  'shell',
  rail.collapsed && 'shell-rail-collapsed',
  rail.animated && 'shell-rail-animated',
  docked && 'shell-workers',
  docked && workerPanel.maximized && 'shell-workers-maximized',
  (workerPanel.resize !== null || rail.resize !== null) && 'shell-resizing',
]

export const RailWidth = styleLength('RailWidth', '--sidebar-width')

const railResizer = (h: H, rail: SidebarRail) =>
  resizer(
    h,
    {
      label: 'Resize the workspace sidebar',
      placement: 'rail-resizer',
      width: rail.width,
      ...railLimits,
      resizing: rail.resize !== null,
      grows: 'ArrowRight',
    },
    {
      started: (x, pointer) => AppMessage.StartedRailResize({ x, pointer }),
      moved: (x, pointer) => AppMessage.MovedRailResize({ x, pointer }),
      cancelled: AppMessage.CancelledRailResize(),
      nudged: (steps) => AppMessage.NudgedRailWidth({ steps }),
    },
  )

const workerDock = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  worker: ThreadResult,
  state: AppModel,
) => {
  const coordinator = openThread(thread, state.selected)

  if (!state.workerPanel.open || coordinator === undefined || !AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  return workerPanel(
    h,
    {
      workers: workersOf(workspace.value, coordinator),
      panel: state.workerPanel,
      now: state.sidebarNow,
      workspace,
      detail: worker,
      markRead: !workspace.value.preview,
    },
    workerActions,
  )
}

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      WatchWorkspace.layer,
      GetThread.layer,
      SendThreadInput.layer,
      CancelThreadRun.layer,
      UploadAttachments.layer,
    ).pipe(Layer.provideMerge(WorkspaceClient.layer)),
  ),
)
