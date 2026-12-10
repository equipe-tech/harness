import { Layer } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'

import { styleLength } from '#components/StyleLength'

import { appHead, changedAttention } from './app-attention.ts'
import {
  changedModelMenu,
  closedDrawer,
  highlightedDrawerRow,
  movedCaret,
  requestedArchive,
  requestedStop,
  startedChat,
  uploadImages,
} from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { content, navigation } from './app-navigation.ts'
import {
  addedProject,
  appProjectDialog,
  cancelledProjectRename,
  changedProjectMenu,
  changedProjectOptions,
  closedProjectSource,
  editedProjectName,
  failedProjectRename,
  openedProjectSettings,
  pickedProjectSource,
  renamedProject,
  startedProjectRename,
  submittedProjectName,
} from './app-projects.ts'
import { deletionThread, selectedId } from './app-queries.ts'
import { savedDraftUpdates } from './app-saved-drafts.ts'
import { alertCommands, openedSettings, savedPreferences, settingsLayer } from './app-settings.ts'
import { railResizer, shellClass, sidebarScrim, workerDock } from './app-shell.ts'
import { AppMessage, idleStop, initialModel } from './app-state.ts'
import { appSubscriptions } from './app-subscriptions.ts'
import { threadNavigationUpdates } from './app-thread-navigation.ts'
import { threadOrganizationUpdates } from './app-thread-organization.ts'
import { RenameProject } from './projects/project-commands.ts'
import { GetNewChat } from './queries/GetNewChat.ts'
import { GetThread } from './queries/GetThread.ts'
import { ListSkills } from './queries/ListSkills.ts'
import { SearchFiles } from './queries/SearchFiles.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { threadStatuses } from './settings/thread-alerts.ts'
import {
  addedImages,
  attachmentIds,
  failedImage,
  removedImage,
} from './workspace/attachment-draft.ts'
import { CancelThreadRun, SendThreadInput, UploadImage } from './workspace/components/Composer.ts'
import {
  ArchiveThread,
  changedArchive,
  UnarchiveThread,
  withoutArchiveError,
} from './workspace/components/ThreadArchive.ts'
import {
  DeleteThread,
  deletionDialog,
  GetThreadDeletion,
  openedDeletion,
} from './workspace/components/ThreadDeletion.ts'
import { submittedMentions, uploadedChipImage, withChipsOfImages } from './workspace/image-chips.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { restoredDrafts, SaveDraft } from './workspace/saved-drafts.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import {
  cancelledRailResize,
  endedRailResize,
  movedRailResize,
  nudgedRail,
  shownRail,
  startedRailResize,
  toggledRail,
} from './workspace/sidebar-rail.ts'
import {
  blankDraft,
  draftBlocked,
  retriedThreadInput,
  updateDraft,
} from './workspace/thread-draft.ts'
import { threadOrganizationLayers } from './workspace/thread-organization.ts'
import { ownsDrag } from './workspace/width-drag.ts'
import {
  cancelledResize,
  closedPanel,
  endedResize,
  movedResize,
  nudgedWidth,
  openedOverview,
  openedWorker,
  startedResize,
} from './workspace/worker-panel.ts'

export const AppNoDeps = AppDef.make({
  init: ($) =>
    initialModel(
      $.props.initialPreferences ?? defaultPreferences,
      $.props.initialBackground ?? null,
      restoredDrafts($.props.initialDrafts ?? []),
    ),
  update: {
    ...threadNavigationUpdates,
    StartedChat: startedChat,
    ChangedProjectMenu: changedProjectMenu,
    PickedProjectSource: pickedProjectSource,
    ClosedProjectSource: closedProjectSource,
    AddedProject: addedProject,
    ChangedProjectOptions: changedProjectOptions,
    StartedProjectRename: startedProjectRename,
    EditedProjectName: editedProjectName,
    SubmittedProjectName: submittedProjectName,
    RenamedProject: renamedProject,
    FailedProjectRename: failedProjectRename,
    CancelledProjectRename: cancelledProjectRename,
    OpenedProjectSettings: openedProjectSettings,
    PickedSettingsProject: ($, { project }) => $.evolve({ settingsProject: project }),
    ...threadOrganizationUpdates,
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
        ? $.evolve({ search: '', panelOpen: true, rail: shownRail, settings: null })
        : $.evolve({ search: null, panelOpen: true }),
    ChangedSearch: ($, { text }) => $.evolve({ search: text }),
    ToggledSidebar: ($) => $.evolve({ panelOpen: (value) => !value }),
    ClosedSidebar: ($) => $.evolve({ panelOpen: false }),
    PressedEscape: ($) => $.evolve({ search: null, panelOpen: false }),
    ...savedDraftUpdates,
    MovedCaret: movedCaret,
    HighlightedDrawerRow: highlightedDrawerRow,
    ClosedDrawer: closedDrawer,
    ChangedModelMenu: changedModelMenu,
    AddedImages: ($, { id, images }) => {
      const { draft, uploads } = addedImages($.model.drafts[id] ?? blankDraft, images)

      return $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: draft }),
        draggingFiles: false,
        archives: (archives) => withoutArchiveError(archives, id),
      }).run(...uploadImages(id, uploads))
    },
    UploadedImage: ($, { id, key, attachment }) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => uploadedChipImage(draft, key, attachment)),
      }),
    FailedImage: ($, { id, key, reason }) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => withChipsOfImages(failedImage(draft, key, reason))),
      }),
    RemovedImage: ($, { id, key }) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => withChipsOfImages(removedImage(draft, key))),
      }),
    DraggedFilesIn: ($) => $.evolve({ draggingFiles: true }),
    DraggedFilesOut: ($) => $.evolve({ draggingFiles: false }),
    SubmittedDraft: ($, { id, newInputId }) => {
      const draft = $.model.drafts[id] ?? blankDraft
      const thread = $.queries.thread
      const running = AsyncResult.isSuccess(thread) && thread.value.status === 'Running'

      if (draftBlocked(draft, running || $.model.settingsSaves[id]?.saving === true)) {
        return $.model
      }

      const mentions = submittedMentions(draft)

      const input = retriedThreadInput(draft.submitted, {
        id,
        inputId: newInputId,
        text: draft.message.text,
        ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
        ...(mentions.length > 0 && { mentions }),
      })

      const { inputId } = input

      return $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, () => ({
            ...draft,
            submitted: input,
            sending: true,
            error: null,
            uploadErrors: [],
          })),
        stops: (stops) => ({ ...stops, [id]: idleStop }),
        archives: (archives) => withoutArchiveError(archives, id),
      }).run(
        SendThreadInput.make(input).pipe(
          Command.match({
            onSuccess: () => AppMessage.AcceptedDraft({ id, inputId }),
            onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
          }),
        ),
      )
    },
    RejectedDraft: ($, { id, inputId, reason }) =>
      $.evolve({
        drafts: (drafts) => {
          const draft = drafts[id]

          return draft?.submitted?.inputId === inputId
            ? { ...drafts, [id]: { ...draft, sending: false, error: reason } }
            : drafts
        },
      }),
    RequestedStop: requestedStop,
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
    RequestedArchive: requestedArchive,
    ArchivedThread: ($, { id, worktree }) =>
      $.evolve({
        archives: (archives) => changedArchive(archives, id, { sending: false, worktree }),
      }),
    RequestedUnarchive: ($, { id }) =>
      $.model.archives[id]?.sending === true
        ? $.evolve({ threadOptions: false, threadMenu: null })
        : $.evolve({
            threadOptions: false,
            threadMenu: null,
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
        ...($.model.settings === null && { selected: id, composing: false }),
        archives: (archives) => changedArchive(archives, id, { sending: false, error: reason }),
      }),
    ChangedThreadOptions: ($, { open }) => $.evolve({ threadOptions: open }),
    RequestedDelete: ($, { id }) =>
      $.model.deletion !== null
        ? $.evolve({ threadOptions: false, threadMenu: null })
        : $.evolve({ threadOptions: false, threadMenu: null, deletion: openedDeletion(id) }).run(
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
    OpenedSettings: ($) => $.evolve(openedSettings),
    PickedSettingsArea: ($, { area }) =>
      $.evolve({ settings: area, settingsProject: null, panelOpen: false }),
    ClosedSettings: ($) => $.evolve({ settings: null, panelOpen: false }),
    ChangedPreferences: ($, { preferences }) =>
      $.evolve({ preferences }).run(...savedPreferences($.model.preferences, preferences)),
    SettledPreferences: ($, { saved }) => $.evolve({ preferencesSaved: saved }),
    ObservedThreads: ($, { threads, preview }) =>
      $.evolve({ threadStatuses: threadStatuses(threads, $.model.threadStatuses) }).run(
        ...alertCommands($.model, threads, preview),
      ),
    ChangedAttention: changedAttention,
    ChangedBackgroundImage: ($, { image }) => $.evolve({ backgroundImage: image }),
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
  head: appHead,
  subscriptions: appSubscriptions,
  view: (h, model) => {
    const { workspace, thread } = h.queries
    const state = { ...model, selected: selectedId(workspace, model, h.props.selected) ?? null }
    const dock = workerDock(h, workspace, thread, h.queries.worker, state)
    const maximized = dock !== undefined && model.workerPanel.maximized

    return h.div
      .class(...shellClass(dock !== undefined, model))
      .onMount(RailWidth({ width: model.rail.width }))
      .children(
        navigation(h, { workspace, thread, projects: h.queries.projects }, state),
        model.panelOpen && sidebarScrim(h),
        AsyncResult.isSuccess(workspace) && railResizer(h, model.rail),
        content(
          h,
          { workspace, thread, files: h.queries.files, skills: h.queries.skills },
          state,
          maximized,
        ),
        dock,
        deletionDialog(h, model.deletion, deletionThread(workspace, model.deletion), {
          closed: AppMessage.ClosedDeletion(),
          confirmed: AppMessage.ConfirmedDelete(),
        }),
        appProjectDialog(h, model),
      )
  },
})

export const RailWidth = styleLength('RailWidth', '--sidebar-width')

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      WatchWorkspace.layer,
      GetNewChat.layer,
      GetThread.layer,
      SearchFiles.layer,
      ListSkills.layer,
      SendThreadInput.layer,
      CancelThreadRun.layer,
      UploadImage.layer,
      ArchiveThread.layer,
      UnarchiveThread.layer,
      GetThreadDeletion.layer,
      DeleteThread.layer,
      RenameProject.layer,
      SaveDraft.layer,
      ...threadOrganizationLayers,
      settingsLayer,
    ).pipe(Layer.provideMerge(WorkspaceClient.layer)),
  ),
)
