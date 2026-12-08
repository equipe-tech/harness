import { ThreadId } from '@harness/contracts/ids'
import { Layer, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'
import { Html, HtmlSubscription } from 'effect/ui/html'

import { styleLength } from '#components/StyleLength'

import {
  createdThreadListed,
  deletionThread,
  liveSidebar,
  selectedId,
  shownThread,
  workspaceQueries,
} from './app-queries.ts'
import { isComposing, sheet } from './app-sheet.ts'
import { railResizer, shellClass, workerDock } from './app-shell.ts'
import { AppMessage, AppModel, idleStop } from './app-state.ts'
import { GetThread } from './queries/GetThread.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { uploadedImages } from './workspace/attachment-draft.ts'
import {
  CancelThreadRun,
  SendThreadInput,
  UploadAttachments,
} from './workspace/components/Composer.ts'
import { sidebar, sidebarTime } from './workspace/components/Sidebar.ts'
import type { SidebarView } from './workspace/components/Sidebar.ts'
import {
  ArchiveThread,
  changedArchive,
  UnarchiveThread,
  withoutArchiveError,
} from './workspace/components/ThreadArchive.ts'
import {
  DeleteThread,
  deletedThread,
  deletionDialog,
  GetThreadDeletion,
  openedDeletion,
} from './workspace/components/ThreadDeletion.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import {
  cancelledRailResize,
  endedRailResize,
  movedRailResize,
  nudgedRail,
  openRail,
  shownRail,
  startedRailResize,
  toggledRail,
} from './workspace/sidebar-rail.ts'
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
  startedResize,
} from './workspace/worker-panel.ts'

export class RememberThread extends Command.Service<RememberThread>()('workspace/RememberThread', {
  args: { id: ThreadId },
  success: Schema.Void,
}) {}

const sidebarActions = (preview: boolean) => ({
  pickedThread: (id: ThreadId) => AppMessage.PickedThread({ id }),
  switchedView: (view: SidebarView) => AppMessage.SwitchedView({ view }),
  toggledProject: (project: string) => AppMessage.ToggledProject({ project }),
  changedSearch: (text: string) => AppMessage.ChangedSearch({ text }),
  toggledSearch: AppMessage.ToggledSearch(),
  closedSidebar: AppMessage.ClosedSidebar(),
  startedChat: !preview && AppMessage.StartedChat(),
  archivedThread: !preview && ((id: ThreadId) => AppMessage.RequestedArchive({ id })),
  unarchivedThread: !preview && ((id: ThreadId) => AppMessage.RequestedUnarchive({ id })),
})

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
    created: null,
    collapsed: [],
    search: null,
    panelOpen: false,
    composing: false,
    drafts: {},
    stops: {},
    settingsSaves: {},
    archives: {},
    threadOptions: false,
    deletion: null,
    workerPanel: closedWorkerPanel,
    overlaidPanel: false,
    rail: openRail,
  }),
  update: {
    PickedThread: ($, { id }) =>
      $.evolve({
        selected: id,
        created: null,
        panelOpen: false,
        composing: false,
        threadOptions: false,
        workerPanel: closedPanel,
      }).run(RememberThread.make({ id }).pipe(Command.asNoop)),
    StartedChat: ($) =>
      $.evolve({ composing: true, panelOpen: false, search: null, workerPanel: closedPanel }),
    CreatedThread: ($, { id }) =>
      $.evolve({ selected: id, created: id, composing: false, workerPanel: closedPanel }).run(
        RememberThread.make({ id }).pipe(Command.asNoop),
      ),
    ListedCreatedThread: ($, { id }) =>
      $.evolve({ created: (created) => (created === id ? null : created) }),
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
        archives: (archives) => withoutArchiveError(archives, id),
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
        archives: (archives) => withoutArchiveError(archives, id),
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
            archives: (archives) => withoutArchiveError(archives, id),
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
    RequestedArchive: ($, { id }) =>
      $.model.archives[id]?.sending === true
        ? $.evolve({ threadOptions: false })
        : $.evolve({
            selected: (selected) => selected ?? shownThread($.queries.thread),
            threadOptions: false,
            archives: (archives) =>
              changedArchive(archives, id, { sending: true, worktree: null, error: null }),
          }).run(
            ArchiveThread.make({ id }).pipe(
              Command.match({
                onSuccess: (worktree) => AppMessage.ArchivedThread({ id, worktree }),
                onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
              }),
            ),
          ),
    ArchivedThread: ($, { id, worktree }) =>
      $.evolve({
        archives: (archives) => changedArchive(archives, id, { sending: false, worktree }),
      }),
    RequestedUnarchive: ($, { id }) =>
      $.model.archives[id]?.sending === true
        ? $.evolve({ threadOptions: false })
        : $.evolve({
            threadOptions: false,
            archives: (archives) => changedArchive(archives, id, { sending: true, error: null }),
          }).run(
            UnarchiveThread.make({ id }).pipe(
              Command.match({
                onSuccess: () => AppMessage.UnarchivedThread({ id }),
                onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
              }),
            ),
          ),
    UnarchivedThread: ($, { id }) =>
      $.evolve({
        archives: (archives) => changedArchive(archives, id, { sending: false, worktree: null }),
      }),
    FailedArchiveChange: ($, { id, reason }) =>
      $.evolve({
        selected: id,
        composing: false,
        archives: (archives) => changedArchive(archives, id, { sending: false, error: reason }),
      }),
    ChangedThreadOptions: ($, { open }) => $.evolve({ threadOptions: open }),
    RequestedDelete: ($, { id }) =>
      $.model.deletion !== null
        ? $.evolve({ threadOptions: false })
        : $.evolve({ threadOptions: false, deletion: openedDeletion(id) }).run(
            GetThreadDeletion.make({ id }).pipe(
              Command.match({
                onSuccess: (impact) => AppMessage.LoadedDeletion({ id, impact }),
                onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
              }),
            ),
          ),
    LoadedDeletion: ($, { id, impact }) =>
      $.model.deletion?.id === id
        ? $.evolve({ deletion: (prompt) => prompt && { ...prompt, impact } })
        : $.model,
    ConfirmedDelete: ($) => {
      const prompt = $.model.deletion

      if (prompt === null || prompt.impact === null || prompt.sending) {
        return $.model
      }

      const { id } = prompt

      return $.evolve({ deletion: { ...prompt, sending: true, error: null } }).run(
        DeleteThread.make({ id, confirmed: prompt.impact }).pipe(
          Command.match({
            onSuccess: (worktree) => AppMessage.DeletedThread({ id, worktree }),
            onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
          }),
        ),
      )
    },
    DeletedThread: ($, { id, worktree }) =>
      $.evolve({
        deletion: (prompt) => deletedThread(prompt, id, worktree),
        selected: (selected) => (selected === id ? null : selected),
        drafts: ({ [id]: _draft, ...drafts }) => drafts,
        archives: ({ [id]: _archive, ...archives }) => archives,
      }),
    FailedDelete: ($, { id, reason }) => {
      const failed = $.evolve({
        deletion: (prompt) =>
          prompt?.id === id ? { ...prompt, sending: false, error: reason } : prompt,
      })

      return reason === 'DeletionChanged' && $.model.deletion?.id === id
        ? $.evolve({
            deletion: (prompt) =>
              prompt && { ...prompt, sending: false, error: reason, impact: null },
          }).run(
            GetThreadDeletion.make({ id }).pipe(
              Command.match({
                onSuccess: (impact) => AppMessage.LoadedDeletion({ id, impact }),
                onFailure: (error) => AppMessage.FailedDelete({ id, reason: error.reason }),
              }),
            ),
          )
        : failed
    },
    ClosedDeletion: ($) =>
      $.model.deletion?.sending === true ? $.model : $.evolve({ deletion: null }),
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
    model.created !== null &&
      createdThreadListed(queries.workspace, model.created) &&
      Subscription.make(
        `listed-${model.created}`,
        Stream.make(AppMessage.ListedCreatedThread({ id: model.created })),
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
    const currentId = selectedId(workspace, model, h.props.selected) ?? null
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
            sidebarActions(workspace.value.preview),
          ),
        model.panelOpen &&
          h.button
            .class('sidebar-scrim')
            .attrs({ type: 'button', tabindex: '-1', 'aria-label': 'Dismiss sidebar' })
            .on('click', AppMessage.ClosedSidebar()),
        AsyncResult.isSuccess(workspace) && railResizer(h, model.rail),
        sheet(h, workspace, thread, state).attr('hidden', maximized ? '' : undefined),
        dock,
        deletionDialog(h, model.deletion, deletionThread(workspace, model.deletion), {
          closed: AppMessage.ClosedDeletion(),
          confirmed: AppMessage.ConfirmedDelete(),
        }),
      )
  },
})

export const RailWidth = styleLength('RailWidth', '--sidebar-width')

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      WatchWorkspace.layer,
      GetThread.layer,
      SendThreadInput.layer,
      CancelThreadRun.layer,
      UploadAttachments.layer,
      ArchiveThread.layer,
      UnarchiveThread.layer,
      GetThreadDeletion.layer,
      DeleteThread.layer,
    ).pipe(Layer.provideMerge(WorkspaceClient.layer)),
  ),
)
