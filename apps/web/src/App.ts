import type { ThreadId } from '@harness/contracts/ids'
import { Equal, Layer } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { Toaster } from 'effect/ui/kit'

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
import { AppDef } from './app-definition.ts'
import { desktopUpdateUpdates } from './app-desktop-update.ts'
import { pullRequestMergeDialog } from './app-environment.ts'
import { inboxUpdates } from './app-inbox.ts'
import { shellLayoutUpdates } from './app-layout.ts'
import { ChangeThreadLifecycle, lifecycleUpdates } from './app-lifecycle.ts'
import { content, navigation } from './app-navigation.ts'
import { acceptedGroupChat } from './app-new-chat-drafts.ts'
import { notificationUpdates } from './app-notifications.ts'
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
import { deletionThread, selectedId, startingThread, titledWorkspace } from './app-queries.ts'
import { changedDraft, savedDraftUpdates } from './app-saved-drafts.ts'
import {
  openedSettings,
  pickedSettingsArea,
  savedPreferences,
  settingsLayer,
} from './app-settings.ts'
import { railResizer, shellClass, sidebarScrim, windowWallpaper, workerDock } from './app-shell.ts'
import { sidebarGroupUpdates } from './app-sidebar-groups.ts'
import { sidebarViewUpdates } from './app-sidebar-views.ts'
import { AppMessage, idleStop, initialModel } from './app-state.ts'
import { appSubscriptions } from './app-subscriptions.ts'
import { threadArchiveUpdates } from './app-thread-archive.ts'
import { threadChangeUpdates } from './app-thread-changes.ts'
import { navigated, threadNavigationUpdates } from './app-thread-navigation.ts'
import { threadOrganizationUpdates } from './app-thread-organization.ts'
import { RenameProject } from './projects/project-commands.ts'
import { GetCheckoutFiles } from './queries/GetCheckoutFiles.ts'
import { GetDiffFiles } from './queries/GetDiffFiles.ts'
import { GetInboxPreviews } from './queries/GetInboxPreviews.ts'
import { GetNewChat } from './queries/GetNewChat.ts'
import { GetPullRequestDetail } from './queries/GetPullRequestDetail.ts'
import { GetThread } from './queries/GetThread.ts'
import { ListSkills } from './queries/ListSkills.ts'
import { SearchFiles } from './queries/SearchFiles.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { PlayCompletionSound } from './settings/completion-sound.ts'
import { defaultPreferences, notificationPreferences } from './settings/preferences.ts'
import { AnnounceQuota } from './settings/quota-alerts.ts'
import { addedImages, failedImage, removedImage } from './workspace/attachment-draft.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { CancelThreadRun, SendThreadInput } from './workspace/components/Composer.ts'
import { FollowedPullRequests } from './workspace/components/FollowedPullRequests.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import {
  ArchiveThread,
  UnarchiveThread,
  withoutArchiveError,
} from './workspace/components/ThreadArchive.ts'
import {
  DeleteThread,
  deletionDialog,
  GetThreadDeletion,
  openedDeletion,
} from './workspace/components/ThreadDeletion.ts'
import { UploadImage } from './workspace/components/UploadImage.ts'
import { uploadedChipImage, withChipsOfImages } from './workspace/image-chips.ts'
import { pullRequestLayers } from './workspace/pull-request-commands.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { restoredDrafts, SaveDraft, SaveNewChatDraft } from './workspace/saved-drafts.ts'
import { TimelinePositions } from './workspace/services/TimelinePositions.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import { restoredShell, SaveShellLayout } from './workspace/shell-layout.ts'
import { shownRail, showsSidebarOverlay } from './workspace/sidebar-rail.ts'
import { deletingThread, startedThreadChange } from './workspace/thread-changes.ts'
import { blankDraft, updateDraft } from './workspace/thread-draft.ts'
import { threadOrganizationLayers } from './workspace/thread-organization.ts'
import {
  closedPanel,
  closedCommandTab,
  openedOverview,
  toggledFinished,
  openedWorker,
} from './workspace/worker-panel.ts'

const loadDeletion = (id: ThreadId) =>
  GetThreadDeletion.make({ id }).pipe(
    Command.match({
      onSuccess: (impact) => AppMessage.LoadedDeletion({ id, impact }),
      onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
    }),
  )

export const AppNoDeps = AppDef.make({
  init: ($) => ({
    ...initialModel(
      $.props.initialPreferences ?? defaultPreferences,
      $.props.initialBackground ?? null,
      restoredDrafts($.props.initialDrafts ?? []),
      $.props.initialNewChatDraft,
      $.props.initialGroupDrafts,
    ),
    ...restoredShell($.props.initialLayout ?? null),
    focused: $.props.initialFocus ?? true,
  }),
  update: {
    ...threadNavigationUpdates,
    ...inboxUpdates,
    ...startupUpdates,
    StartedChat: startedChat,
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
    PressedEscape: ($) =>
      $.model.groupEditor || $.model.groupError
        ? $.evolve({ groupEditor: null, groupError: null })
        : $.model.selection
          ? $.evolve({ selection: null })
          : $.evolve({ search: null, panelOpen: false }),
    ...savedDraftUpdates,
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
    DraggedFilesIn: ($) => $.evolve({ draggingFiles: true }),
    DraggedFilesOut: ($) => $.evolve({ draggingFiles: false }),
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
    ChangedThreadOptions: ($, { open }) => $.evolve({ threadOptions: open }),
    RequestedDelete: ($, { id }) =>
      $.model.deletion !== null || deletingThread($.model.threadChanges, id)
        ? $.evolve({ threadOptions: false, threadMenu: null })
        : $.evolve({ threadOptions: false, threadMenu: null, deletion: openedDeletion(id) }).run(
            loadDeletion(id),
          ),
    LoadedDeletion: ($, { id, impact }) =>
      $.model.deletion?.id === id
        ? $.evolve({ deletion: (prompt) => prompt && { ...prompt, impact } })
        : $.model,
    ConfirmedDelete: ($) => {
      const prompt = $.model.deletion

      if (prompt === null || prompt.impact === null || prompt.sending || prompt.kept !== null) {
        return $.model
      }

      const { id } = prompt

      return $.evolve({
        ...startedThreadChange($.model, id, { _tag: 'Delete' }),
        deletion: { ...prompt, sending: true, error: null },
      }).run(
        DeleteThread.make({ id, confirmed: prompt.impact }).pipe(
          Command.match({
            onSuccess: (worktree) => AppMessage.DeletedThread({ id, worktree }),
            onFailure: ({ reason }) => AppMessage.FailedDelete({ id, reason }),
          }),
        ),
      )
    },
    FailedDelete: ($, { id, reason }) => {
      const prompt = $.model.deletion

      if (prompt?.id !== id) {
        return $.model
      }

      const changed = reason === 'DeletionChanged'

      const failed = $.evolve({
        threadChanges: (changes) =>
          changes.filter((change) => change.id !== id || change.edit._tag !== 'Delete'),
        deletion: {
          ...prompt,
          sending: false,
          error: reason,
          impact: changed ? null : prompt.impact,
        },
      })

      return changed ? failed.run(loadDeletion(id)) : failed
    },
    ClosedDeletion: ($) =>
      $.model.deletion?.sending === true ? $.model : $.evolve({ deletion: null }),
    ToggledWorkerTray: ($) =>
      $.evolve({
        workerPanel: (panel) => ({ ...panel, tray: panel.tray === 'Workers' ? null : 'Workers' }),
      }),
    ToggledCommandTray: ($) =>
      $.evolve({
        workerPanel: (panel) => ({ ...panel, tray: panel.tray === 'Commands' ? null : 'Commands' }),
      }),
    ...commandUpdates,
    ...pullRequestWatchUpdates,
    ...pullRequestActionUpdates,
    ...pullRequestAgentUpdates,
    ...pullRequestPageUpdates,
    RetriedCommands: ($) => $.evolve({ commandAttempt: (attempt) => attempt + 1 }),
    OpenedCommand: ($, { target }) =>
      $.evolve({
        workerPanel: (panel) => ({ ...panel, view: 'Command', open: true, command: target }),
      }),
    ClosedCommandTab: ($) => $.evolve({ workerPanel: closedCommandTab }),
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
    ChangedUsageDialog: ($, { open }) => $.evolve({ usageDialogOpen: open }),
    ClosedSettings: ($) => $.evolve({ settings: null, panelOpen: false }),
    ChangedSystemDark: ($, { dark }) => $.evolve({ systemDark: dark }),
    ChangedPreferences: ($, { preferences }) =>
      $.evolve({ preferences, pendingPreferenceSaves: (count) => count + 1 }).run(
        ...savedPreferences($.model.preferences, preferences),
      ),
    SyncedNotifications: ($, { notifications }) => {
      const { preferences } = $.model

      if (
        $.model.pendingPreferenceSaves > 0 ||
        Equal.equals(notificationPreferences(preferences), notifications)
      ) {
        return $.model
      }

      return $.evolve({ preferences: { ...preferences, ...notifications } }).run(
        ...(preferences.systemNotifications && !notifications.systemNotifications
          ? [Command.interrupt(AnnounceQuota)]
          : []),
        ...(preferences.completionSound !== 'None' && notifications.completionSound === 'None'
          ? [PlayCompletionSound.make({ sound: 'None' }).pipe(Command.asNoop)]
          : []),
      )
    },
    SettledPreferences: ($, { saved }) =>
      $.evolve({ preferencesSaved: saved, pendingPreferenceSaves: (count) => count - 1 }),
    ...notificationUpdates,
    ...desktopUpdateUpdates,
    ChangedAttention: changedAttention,
    ChangedBackgroundImage: ($, { image }) => $.evolve({ backgroundImage: image }),
  },
  head: appHead,
  subscriptions: appSubscriptions,
  view: (h, model) => {
    const { workspace, thread } = h.queries
    const state = { ...model, selected: selectedId(workspace, model, h.props.selected) ?? null }
    const titled = titledWorkspace(workspace, state)

    const dock = workerDock(h, workspace, thread, h.queries.worker, state, {
      detail: h.queries.pullRequestDetail,
      checkoutFiles: h.queries.checkoutFiles,
      diffFiles: h.queries.diffFiles,
    })

    const maximized = dock !== undefined && model.workerPanel.maximized

    const shell = h.div
      .class(...shellClass(dock !== undefined, model))
      .attr('data-chat-width', model.preferences.chatWidth.toLowerCase())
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
        content(
          h,
          { workspace: titled, thread, files: h.queries.files, skills: h.queries.skills },
          state,
          maximized,
        ),
        dock,
        deletionDialog(h, model.deletion, deletionThread(titled, model.deletion), {
          closed: AppMessage.ClosedDeletion(),
          confirmed: AppMessage.ConfirmedDelete(),
        }),
        pullRequestMergeDialog(h, state, workspace),
        appProjectDialog(h, model),
        model.preferences.inAppNotifications &&
          notificationToasts(
            h,
            (key) => AppMessage.OpenedAlert({ key }),
            (key) => AppMessage.DismissedAlert({ key }),
          ),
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
      DeleteBackgroundCommand.layer,
      GetInboxPreviews.layer,
      GetNewChat.layer,
      GetPullRequestDetail.layer,
      GetCheckoutFiles.layer,
      GetDiffFiles.layer,
      GetThread.layer,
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
      SaveShellLayout.layer,
      SaveNewChatDraft.layer,
      ...threadOrganizationLayers,
      ...pullRequestLayers,
      settingsLayer,
    ).pipe(Layer.provideMerge(WorkspaceClient.layer), Layer.provideMerge(Toaster.layer)),
  ),
)
