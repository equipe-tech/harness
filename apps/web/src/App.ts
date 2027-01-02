import { Layer } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { Toaster } from 'effect/ui/kit'

import { ControlTooltip } from '#components/ControlTooltip'
import { brandMark } from '#components/Icon'
import { notificationToasts } from '#components/NotificationToasts'
import { styleLength } from '#components/StyleLength'

import { appHead, changedAttention } from './app-attention.ts'
import { commandUpdates, DeleteBackgroundCommand } from './app-background.ts'
import { openedBranchChat } from './app-branch-chat.ts'
import { bulkThreadUpdates } from './app-bulk-threads.ts'
import {
  changedModelMenu,
  closedDrawer,
  highlightedDrawerRow,
  movedCaret,
  requestedArchive,
  requestedStop,
  startedChat,
  startupUpdates,
  uploadImages,
} from './app-composer.ts'
import { AppDef, dispatchAppUpdates } from './app-definition.ts'
import { desktopUpdateUpdates } from './app-desktop-update.ts'
import { enteredDraftUpdates } from './app-entered-draft.ts'
import { pullRequestMergeDialog } from './app-environment.ts'
import { inboxUpdates } from './app-inbox.ts'
import { shellLayoutUpdates } from './app-layout.ts'
import { ChangeThreadLifecycle, lifecycleUpdates } from './app-lifecycle.ts'
import { messageEditUpdates } from './app-message-edit.ts'
import { content, navigation } from './app-navigation.ts'
import { acceptedGroupChat } from './app-new-chat-drafts.ts'
import { notificationUpdates } from './app-notifications.ts'
import { appPalette, paletteUpdates } from './app-palette.ts'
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
import { pullRequestActionUpdates } from './app-pull-request-actions.ts'
import { pullRequestAgentUpdates } from './app-pull-request-agent.ts'
import { pullRequestPageUpdates } from './app-pull-request-page.ts'
import { pullRequestWatchUpdates, watchGeneration } from './app-pull-request-watch.ts'
import { deletionTitle, selectedId, startingThread, titledWorkspace } from './app-queries.ts'
import { roomUpdates } from './app-room-updates.ts'
import { roomDock, roomOffDialog } from './app-room-view.ts'
import { changedDraft, savedDraftUpdates } from './app-saved-drafts.ts'
import {
  openedSettings,
  pickedSettingsArea,
  preferenceUpdates,
  settingsLayer,
  settingsSearchUpdates,
} from './app-settings.ts'
import { railResizer, shellClass, sidebarScrim, windowWallpaper, workerDock } from './app-shell.ts'
import { sideChatChangeUpdates } from './app-side-chat-changes.ts'
import { sideChatDeletionDialog } from './app-side-chat-view.ts'
import { sideChatUpdates } from './app-side-chats.ts'
import { sidebarGroupUpdates } from './app-sidebar-groups.ts'
import { sidebarViewUpdates } from './app-sidebar-views.ts'
import { AppMessage, initialModel } from './app-state.ts'
import { appSubscriptions } from './app-subscriptions.ts'
import { CloseTerminal, OpenTerminal, RestartTerminal, terminalUpdates } from './app-terminals.ts'
import { threadArchiveUpdates } from './app-thread-archive.ts'
import { threadChangeUpdates } from './app-thread-changes.ts'
import { threadDeletionUpdates } from './app-thread-deletion.ts'
import { threadForkUpdates } from './app-thread-forks.ts'
import { dropsDelayedAction, navigated, threadNavigationUpdates } from './app-thread-navigation.ts'
import { threadOrganizationUpdates } from './app-thread-organization.ts'
import { threadPlacementUpdates } from './app-thread-placement.ts'
import { threadPreviewCard } from './app-thread-preview.ts'
import { RenameProject } from './projects/project-commands.ts'
import { GetCheckoutFiles } from './queries/GetCheckoutFiles.ts'
import { GetDiffFiles } from './queries/GetDiffFiles.ts'
import { GetInboxPreviews } from './queries/GetInboxPreviews.ts'
import { GetInheritedConversation } from './queries/GetInheritedConversation.ts'
import { GetMemberQuestion } from './queries/GetMemberQuestion.ts'
import { GetNewChat } from './queries/GetNewChat.ts'
import { GetPullRequestDetail } from './queries/GetPullRequestDetail.ts'
import { GetThread } from './queries/GetThread.ts'
import { ListProjects } from './queries/ListProjects.ts'
import { ListSkills } from './queries/ListSkills.ts'
import { SearchFiles } from './queries/SearchFiles.ts'
import { WatchRoom } from './queries/WatchRoom.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { addedImages, failedImage, removedImage } from './workspace/attachment-draft.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { CancelThreadRun, SendThreadInput } from './workspace/components/Composer.ts'
import { FollowedPullRequests } from './workspace/components/FollowedPullRequests.ts'
import { groupDialog } from './workspace/components/GroupDialog.ts'
import { messageEditDialog } from './workspace/components/MessageEdit.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import { roomLossDialog } from './workspace/components/RoomLossDialog.ts'
import {
  ArchiveThread,
  UnarchiveThread,
  withoutArchiveError,
} from './workspace/components/ThreadArchive.ts'
import {
  DeleteThread,
  deletionDialog,
  GetThreadDeletion,
} from './workspace/components/ThreadDeletion.ts'
import { UploadImage } from './workspace/components/UploadImage.ts'
import { shownThreadPrompt } from './workspace/deletion-prompts.ts'
import { uploadedChipImage, withChipsOfImages } from './workspace/image-chips.ts'
import { LoadSentImages, SendMessageEdit } from './workspace/message-edit.ts'
import { pullRequestLayers } from './workspace/pull-request-commands.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { roomCommandLayer } from './workspace/room-commands.ts'
import { idleStop } from './workspace/run-stop-state.ts'
import { restoredDrafts, SaveDraft, SaveNewChatDraft } from './workspace/saved-drafts.ts'
import { restoredRoomDrafts, SaveRoomDraft } from './workspace/saved-room-drafts.ts'
import { TerminalInput } from './workspace/services/TerminalInput.ts'
import { TimelinePositions } from './workspace/services/TimelinePositions.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import { restoredShell, SaveShellLayout } from './workspace/shell-layout.ts'
import { sideChatLayers } from './workspace/side-chat-commands.ts'
import { showsSidebarOverlay } from './workspace/sidebar-rail.ts'
import { blankDraft, updateDraft } from './workspace/thread-draft.ts'
import { BeginFork } from './workspace/thread-forks.ts'
import { threadOrganizationLayers } from './workspace/thread-organization.ts'
import { PlaceThreads } from './workspace/thread-placement.ts'
import {
  closedPanel,
  closedCommandTab,
  closedPreview,
  openedOverview,
  openedPreview,
  toggledFinished,
  openedWorker,
} from './workspace/worker-panel.ts'

export const AppNoDeps = AppDef.make({
  init: ($) => ({
    ...initialModel(
      $.props.initialPreferences ?? defaultPreferences,
      $.props.initialBackground ?? null,
      restoredDrafts($.props.initialDrafts ?? []),
      $.props.initialNewChatDraft,
      $.props.initialGroupDrafts,
      restoredRoomDrafts($.props.initialRoomDrafts ?? []),
    ),
    ...restoredShell($.props.initialLayout ?? null),
    focused: $.props.initialFocus ?? true,
  }),
  update: dispatchAppUpdates({
    ...threadNavigationUpdates,
    ...inboxUpdates,
    ...startupUpdates,
    StartedChat: ($, message) =>
      $.combine(
        ($) => startedChat($, message),
        ($) => $.run(dropsDelayedAction),
      ),
    OpenedBranchChat: openedBranchChat,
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
    ...threadChangeUpdates,
    FailedChatSubmission: ($, { inputId }) =>
      $.model.creating === inputId ? $.evolve({ creating: null }) : $.model,
    CreatedThread: ($, event) =>
      $.combine(
        ($) => acceptedGroupChat($, event),
        ($) => {
          const { id, pending } = event

          if ($.model.creating !== pending.inputId) {
            return $.model
          }

          return $.evolve({
            ...navigated,
            selected: id,
            created: id,
            starting: (starting) =>
              starting?.request.inputId === pending.inputId
                ? { ...starting, thread: id }
                : starting,
            composing: false,
            workerPanel: closedPanel,
            drafts: (drafts) =>
              updateDraft(drafts, id, (draft) => ({ ...draft, awaitingEcho: pending })),
          }).run(RememberThread.make({ id }).pipe(Command.asNoop))
        },
      ),
    ListedCreatedThread: ($, { id }) =>
      $.evolve({ created: (created) => (created === id ? null : created) }),
    ...sidebarViewUpdates,
    UpdatedSidebarTime: ($, { now }) => $.evolve({ sidebarNow: now }),
    ...paletteUpdates,
    ToggledSidebar: ($) => $.evolve({ panelOpen: (value) => !value }),
    ClosedSidebar: ($) => $.evolve({ panelOpen: false }),
    PressedEscape: ($) =>
      $.model.groupEditor || $.model.groupError
        ? $.evolve({ groupEditor: null, groupError: null })
        : $.model.selection
          ? $.evolve({ selection: null })
          : $.evolve({ panelOpen: false }),
    ...savedDraftUpdates,
    ...enteredDraftUpdates,
    ...sideChatUpdates,
    ...sideChatChangeUpdates,
    ...threadForkUpdates,
    ...messageEditUpdates,
    ...roomUpdates,
    MovedCaret: movedCaret,
    HighlightedDrawerRow: highlightedDrawerRow,
    ClosedDrawer: closedDrawer,
    ChangedModelMenu: changedModelMenu,
    AddedImages: ($, { id, images }) => {
      if (startingThread($.queries, id)) {
        return $.model
      }

      const { draft, uploads } = addedImages($.model.drafts[id] ?? blankDraft, images)

      return $.combine(
        ($) =>
          $.evolve({
            drafts: (drafts) => ({ ...drafts, [id]: { ...draft, recall: null } }),
            archives: (archives) => withoutArchiveError(archives, id),
          }).run(...uploadImages(id, uploads)),
        changedDraft($.model, id),
      )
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
      $.combine(
        ($) =>
          $.evolve({
            drafts: (drafts) =>
              updateDraft(drafts, id, (draft) => withChipsOfImages(removedImage(draft, key))),
          }),
        changedDraft($.model, id),
      ),
    DraggedFilesIn: ($, { id }) => $.evolve({ draggingFiles: id }),
    DraggedFilesOut: ($) => $.evolve({ draggingFiles: null }),
    RequestedStop: requestedStop,
    StoppedRun: ($, { id, runId }) =>
      $.evolve({
        stops: (stops) =>
          stops[id]?.runId === runId ? { ...stops, [id]: { ...idleStop, runId } } : stops,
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
    ...threadArchiveUpdates,
    ...bulkThreadUpdates,
    ...lifecycleUpdates,
    ...sidebarGroupUpdates,
    ...threadPlacementUpdates,
    ChangedThreadOptions: ($, { open }) => $.evolve({ threadOptions: open }),
    ...threadDeletionUpdates,
    ToggledTray: ($, { tray }) =>
      $.evolve({
        workerPanel: (panel) => ({ ...panel, tray: panel.tray === tray ? null : tray }),
      }),
    ...commandUpdates,
    ...pullRequestWatchUpdates,
    ...pullRequestActionUpdates,
    ...pullRequestAgentUpdates,
    ...pullRequestPageUpdates,
    ...terminalUpdates,
    RetriedCommands: ($) => $.evolve({ commandAttempt: (attempt) => attempt + 1 }),
    OpenedCommand: ($, { target }) =>
      $.evolve({
        workerPanel: (panel) => ({ ...panel, view: 'Command', open: true, command: target }),
      }),
    ClosedCommandTab: ($) => $.evolve({ workerPanel: closedCommandTab }),
    PickedPreview: ($, { preview }) =>
      $.evolve({ workerPanel: (panel) => openedPreview(panel, preview) }),
    ClosedPreview: ($) => $.evolve({ workerPanel: closedPreview }),
    OpenedWorker: ($, { id }) => $.evolve({ workerPanel: (panel) => openedWorker(panel, id) }),
    ToggledFinished: ($, { list }) =>
      $.evolve({ workerPanel: (panel) => toggledFinished(panel, list) }),
    FocusedOverviewRow: ($, { row }) =>
      $.evolve({ workerPanel: (panel) => ({ ...panel, focusedRow: row }) }),
    OpenedWorkerOverview: ($) => $.evolve({ workerPanel: openedOverview }),
    ClosedWorkerTab: ($) =>
      $.evolve({
        workerPanel: (panel) => ({
          ...panel,
          worker: null,
          view: panel.view === 'Worker' ? 'Overview' : panel.view,
        }),
      }),
    ...shellLayoutUpdates,
    ChangedPanelOverlay: ($, { overlaid }) => $.evolve({ overlaidPanel: overlaid }),
    ChangedSidebarOverlay: ($, { overlaid }) => $.evolve({ overlaidSidebar: overlaid }),
    OpenedSettings: ($) => $.evolve(openedSettings($.model)),
    OpenedServerSettings: ($) => $.evolve({ ...openedSettings($.model), settings: 'Server' }),
    PickedSettingsArea: ($, { area }) => $.evolve(pickedSettingsArea($.model, area)),
    ...settingsSearchUpdates,
    ChangedUsageDialog: ($, { open }) => $.evolve({ usageDialogOpen: open }),
    PickedUsageView: ($, { view }) => $.evolve({ usageView: view }),
    ClosedSettings: ($) => $.evolve({ settings: null, panelOpen: false }),
    ChangedSystemDark: ($, { dark }) => $.evolve({ systemDark: dark }),
    ...preferenceUpdates,
    ...notificationUpdates,
    ...desktopUpdateUpdates,
    ChangedAttention: changedAttention,
    ChangedBackgroundImage: ($, { image }) => $.evolve({ backgroundImage: image }),
  }),
  head: appHead,
  subscriptions: appSubscriptions,
  view: (h, model) => {
    const { workspace, thread } = h.queries
    const state = { ...model, selected: selectedId(workspace, model, h.props.selected) ?? null }
    const deletion = shownThreadPrompt(model.deletions)
    const titled = titledWorkspace(workspace, state)

    const sources = { files: h.queries.files, skills: h.queries.skills }

    const dock =
      roomDock(h, state, h.queries) ??
      workerDock(
        h,
        titled,
        thread,
        h.queries.worker,
        h.queries.sideChat,
        state,
        {
          detail: h.queries.pullRequestDetail,
          checkoutFiles: h.queries.checkoutFiles,
          diffFiles: h.queries.diffFiles,
        },
        sources,
      )

    const maximized = dock !== undefined && model.workerPanel.maximized

    const shell = h.div
      .class(...shellClass(dock !== undefined, model))
      .attrs({
        'data-chat-width': model.preferences.chatWidth.toLowerCase(),
        'data-composer-style': model.preferences.composerStyle.toLowerCase(),
      })
      .onMount(RailWidth({ width: model.rail.width }))
      .children(
        windowWallpaper(h, workspace, state, maximized),
        h.div
          .class('desktop-rail-header')
          .children(brandMark(h), h.span.class('desktop-rail-name').children('Harness')),
        navigation(
          h,
          {
            workspace,
            thread,
            projects: h.queries.projects,
            previews: h.queries.inboxPreviews,
          },
          state,
        ),
        showsSidebarOverlay(model) && sidebarScrim(h),
        AsyncResult.isSuccess(workspace) && railResizer(h, model.rail),
        threadPreviewCard(h, { workspace, thread }, state),
        content(
          h,
          { workspace: titled, thread, inherited: h.queries.inherited, ...sources },
          state,
          maximized,
        ),
        dock,
        deletionDialog(h, deletion, deletionTitle(titled, deletion), {
          closed: AppMessage.ClosedDeletion(),
          confirmed: AppMessage.ConfirmedDelete(),
        }),
        sideChatDeletionDialog(h, workspace, model),
        messageEditDialog(h, model.messageEdit, {
          closed: AppMessage.ClosedEdit(),
          confirmed: AppMessage.ConfirmedEdit(),
        }),
        pullRequestMergeDialog(h, state, workspace),
        groupDialog(h, model),
        roomOffDialog(h, state, h.queries),
        roomLossDialog(h, state, workspace),
        appProjectDialog(h, model),
        appPalette(h, { model, props: h.props, queries: h.queries }),
        model.preferences.inAppNotifications &&
          notificationToasts(
            h,
            (key) => AppMessage.OpenedAlert({ key }),
            (key) => AppMessage.DismissedAlert({ key }),
          ),
        ControlTooltip(h, {}),
      )

    return FollowedPullRequests(h, {
      key: 'followed-pull-requests',
      props: { generation: watchGeneration(workspace) },
      view: () => shell,
    })
  },
})

export const RailWidth = styleLength('RailWidth', '--sidebar-width')

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      WatchWorkspace.layer,
      ChangeThreadGroup.layer,
      PlaceThreads.layer,
      DeleteBackgroundCommand.layer,
      OpenTerminal.layer,
      CloseTerminal.layer,
      RestartTerminal.layer,
      GetInboxPreviews.layer,
      GetMemberQuestion.layer,
      WatchRoom.layer,
      GetNewChat.layer,
      ListProjects.layer,
      GetPullRequestDetail.layer,
      GetCheckoutFiles.layer,
      GetDiffFiles.layer,
      GetThread.layer,
      GetInheritedConversation.layer,
      TimelinePositions.layer,
      SearchFiles.layer,
      ListSkills.layer,
      CreateThread.layer,
      SendThreadInput.layer,
      CancelThreadRun.layer,
      UploadImage.layer,
      ArchiveThread.layer,
      ChangeThreadLifecycle.layer,
      UnarchiveThread.layer,
      GetThreadDeletion.layer,
      DeleteThread.layer,
      RenameProject.layer,
      SaveDraft.layer,
      SaveRoomDraft.layer,
      roomCommandLayer,
      SaveShellLayout.layer,
      SaveNewChatDraft.layer,
      ...threadOrganizationLayers,
      ...pullRequestLayers,
      ...sideChatLayers,
      BeginFork.layer,
      SendMessageEdit.layer,
      LoadSentImages.layer,
      settingsLayer,
    ).pipe(
      Layer.provideMerge(TerminalInput.layer),
      Layer.provideMerge(WorkspaceClient.layer),
      Layer.provideMerge(Toaster.layer),
    ),
  ),
)
