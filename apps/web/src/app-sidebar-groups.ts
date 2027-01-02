import type { GroupThreads } from '@harness/contracts/coordination'
import { groupReference } from '@harness/contracts/mention'
import { Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { bulkThreadUpdates } from './app-bulk-threads.ts'
import { startedChat } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { lifecycleUpdates } from './app-lifecycle.ts'
import { liveSidebar, selectedId } from './app-queries.ts'
import { finishedRoomLoss, startedRoomLoss } from './app-room-loss.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { startedTeamPrompt } from './app-team-prompt.ts'
import { shownSidebarOrder } from './app-thread-navigation.ts'
import { bulkTargets } from './workspace/bulk-threads.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { settledGroupMove, startedGroupMove } from './workspace/group-moves.ts'
import type { RoomLoss } from './workspace/room-panel.ts'
import { selectionMenuKey, selectionPlans } from './workspace/selection-actions.ts'
import type { GroupAction } from './workspace/sidebar-groups.ts'
import {
  changedHeadingMenu,
  currentGroup,
  describedGroup,
  groupDescription,
  groupLifecycle,
  groupRequest,
  membershipRequest,
} from './workspace/sidebar-groups.ts'
import type { DescribedGroup, GroupEditor } from './workspace/sidebar-groups.ts'
import { pickSelection, selectableThread } from './workspace/sidebar-selection.ts'
import type { SidebarSelection } from './workspace/sidebar-selection.ts'
import { CopyText } from './workspace/thread-organization.ts'
import { isLifecycleHidden } from './workspace/thread-summary.ts'
import { currentWorkspace } from './workspace/workspace-connection.ts'

export const visibleWorkspace = ($: AppUpdate) => {
  const workspace = currentWorkspace($.queries.workspace)

  if (!workspace) {
    return undefined
  }

  const selected = selectedId(workspace, $.model, $.props.selected) ?? null

  return liveSidebar(workspace.value, $.queries.thread, selected, $.model.threadChanges)
}

export const groupingLocked = ({ groupPending, lifecycleBatch, rooms }: AppModel) =>
  groupPending || rooms.loss !== null || rooms.team !== null || lifecycleBatch?.phase === 'Pending'

export const groupingAvailable = (workspace: AppUpdate['queries']['workspace'], model: AppModel) =>
  currentWorkspace(workspace) !== undefined && !groupingLocked(model)

export const acceptsDrops = ({ groupEditor, view, rooms }: AppModel) =>
  rooms.loss === null && rooms.team === null && groupEditor === null && view === 'Threads'

const offersSelectionMenu = ({ model, props, queries: { workspace, thread } }: AppScope) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return false
  }

  const selected = selectedId(workspace, model, props.selected) ?? null
  const live = liveSidebar(workspace.value, thread, selected, model.threadChanges)

  return selectionPlans(live, model) !== null
}

export const staleSelectionMenu = (scope: AppScope) =>
  scope.model.groupMenu?.key === selectionMenuKey &&
  !offersSelectionMenu(scope) &&
  Subscription.make(
    'stale-selection-menu',
    Stream.make(
      AppMessage.ChangedGroupMenu({ key: selectionMenuKey, open: false, context: false }),
    ),
  )

const closePanel = { groupMenu: null, threadMenu: null, groupEditor: null, groupError: null }

const startPanel = { ...closePanel, lifecycleBatch: null }

export const submitGroup = (
  $: AppUpdate,
  request: typeof GroupThreads.Type,
  confirmed?: RoomLoss,
) => {
  if (groupingLocked($.model)) {
    return $.model
  }

  const workspace = visibleWorkspace($)

  if (!workspace) {
    return $.evolve({ lifecycleBatch: null, groupError: 'Unavailable' })
  }

  const { expectedMemberships, project } = request

  if (expectedMemberships) {
    const [first] = expectedMemberships

    if (
      !first ||
      !bulkTargets(workspace, $.model, { project, expectedMemberships, anchor: first.thread })
    ) {
      return $.evolve({ lifecycleBatch: null, groupError: 'InvalidSettings' })
    }
  }

  const edit = { _tag: 'Group', request } as const

  const count =
    !confirmed && (startedTeamPrompt($, edit, workspace) ?? startedRoomLoss($, edit, workspace))

  if (count) {
    return count
  }

  const sequence = $.model.groupSequence + 1

  return $.evolve({
    rooms: { ...$.model.rooms, loss: confirmed ?? null },
    ...startedGroupMove($.model, sequence, request, workspace.threads),
    groupPending: true,
    lifecycleBatch: null,
    groupSequence: sequence,
    groupError: null,
    threadMenu: null,
    groupMenu: null,
  }).run(
    ChangeThreadGroup.make({ request }).pipe(
      Command.match({
        onSuccess: (settings) =>
          AppMessage.SettledGroupChange({
            sequence,
            error: settings.project === request.project ? null : 'Unavailable',
          }),
        onFailure: (error) =>
          confirmed && error._tag === 'RoomError' && error.reason === 'Changed'
            ? AppMessage.RefusedRoomLoss({ sequence })
            : AppMessage.SettledGroupChange({
                sequence,
                error: error._tag === 'RoomError' ? 'InvalidSettings' : error.reason,
              }),
      }),
    ),
  )
}

const chooseGroup = (
  $: AppUpdate,
  selection: SidebarSelection,
  action: 'Move' | 'Create' | 'Remove',
) => {
  if (groupingLocked($.model)) {
    return $.model
  }

  if (action === 'Remove') {
    return submitGroup($, { ...membershipRequest(selection), action: 'remove' })
  }

  return $.evolve({
    ...startPanel,
    selection,
    groupEditor:
      action === 'Move'
        ? { mode: 'Move', selection }
        : { mode: 'Create', selection, ...groupDescription() },
  })
}

type GroupPick = Extract<typeof AppMessage.Type, { _tag: 'PickedGroupAction' }>

const groupTarget = (
  workspace: NonNullable<ReturnType<typeof visibleWorkspace>>,
  archives: AppModel['archives'],
  { project, group, action, ids }: GroupPick,
) => {
  const members = workspace.threads.filter(
    (row) => row.project === project && row.group?.id === group && row.coordinator === undefined,
  )

  const captured = ids && new Set(ids)

  const rows = members.filter(
    (row) =>
      selectableThread(row) &&
      archives[row.id]?.target !== 'Archived' &&
      (!captured || captured.has(row.id)) &&
      (action === 'ArchiveCompleted'
        ? row.lifecycle?.state === 'Completed'
        : !isLifecycleHidden(row)),
  )

  const [first] = rows
  const original = members[0]?.group

  if (!original || (ids && ids.length !== rows.length)) {
    return undefined
  }

  const selection = first && {
    project,
    anchor: first.id,
    expectedMemberships: rows.map(({ id }) => ({ thread: id, group })),
  }

  return { project, members, original, selection }
}

const startGroupChat = (
  $: AppUpdate,
  workspace: NonNullable<ReturnType<typeof visibleWorkspace>>,
  project: string,
  group: string,
) =>
  currentGroup(workspace.threads, project, group)
    ? $.combine(
        ($) => $.evolve({ ...startPanel, selection: null }),
        ($) => startedChat($, AppMessage.StartedChat({ project, group })),
      )
    : $.evolve({ ...startPanel, groupError: 'InvalidSettings' })

const copyGroupReference = ($: AppUpdate, group: string) =>
  $.evolve(closePanel).run(
    CopyText.make({ text: groupReference(group) }).pipe(
      Command.match({
        onSuccess: () => Component.noop,
        onFailure: () => AppMessage.FailedGroupCopy(),
      }),
    ),
  )

const openUngroup = (
  $: AppUpdate,
  workspace: NonNullable<ReturnType<typeof visibleWorkspace>>,
  groupEditor: Extract<GroupEditor, { mode: 'Ungroup' }>,
) => {
  const request = groupRequest(groupEditor)
  const edit = request && ({ _tag: 'Group', request } as const)

  return (
    (edit && (startedTeamPrompt($, edit, workspace) ?? startedRoomLoss($, edit, workspace))) ??
    $.evolve({ ...startPanel, groupEditor })
  )
}

const pickedGroupAction = AppDef.update('PickedGroupAction', ($, pick) => {
  const workspace = visibleWorkspace($)

  if (!workspace || groupingLocked($.model)) {
    return $.evolve({ groupMenu: null, threadMenu: null })
  }

  const target = groupTarget(workspace, $.model.archives, pick)

  if (!target) {
    return $.evolve({ ...startPanel, groupError: 'InvalidSettings' })
  }

  const { project, members, original, selection } = target

  switch (pick.action) {
    case 'New':
      return startGroupChat($, workspace, project, original.id)
    case 'CopyReference':
      return copyGroupReference($, original.id)
    case 'Edit':
      return $.evolve({
        ...startPanel,
        groupEditor: {
          mode: 'Edit',
          project,
          original,
          ...groupDescription(original),
        },
      })
    case 'Ungroup':
      return openUngroup($, workspace, {
        mode: 'Ungroup',
        project,
        original,
        threads: members.map(({ id }) => id),
      })
    default:
      return selection
        ? applySelectionAction($, workspace, selection, pick.action)
        : $.evolve({ ...startPanel, groupError: 'InvalidSettings' })
  }
})

const applySelectionAction = (
  $: AppUpdate,
  workspace: NonNullable<ReturnType<typeof visibleWorkspace>>,
  selection: SidebarSelection,
  action: Exclude<GroupAction, 'New' | 'CopyReference' | 'Edit' | 'Ungroup'>,
) => {
  if (groupLifecycle(action)) {
    const ids = selection.expectedMemberships.map(({ thread }) => thread)

    return $.combine(
      ($) => $.evolve({ ...startPanel, selection }),
      ($) => lifecycleUpdates.RequestedLifecycle($, AppMessage.RequestedLifecycle({ ids, action })),
    )
  }

  switch (action) {
    case 'Select':
      return $.evolve({ ...startPanel, selection })
    case 'Move':
      return chooseGroup($, selection, action)
    default: {
      const targets = bulkTargets(workspace, $.model, selection, action === 'ArchiveCompleted')

      if (!targets) {
        return $.evolve({ ...startPanel, groupError: 'InvalidSettings' })
      }

      const plan = targets(action === 'ArchiveCompleted' ? 'Archive' : action)

      return $.combine(
        ($) => $.evolve({ ...startPanel, selection }),
        ($) => bulkThreadUpdates.RequestedBulkThreads($, AppMessage.RequestedBulkThreads({ plan })),
      )
    }
  }
}

const pickedSelection = AppDef.update('PickedSelection', ($, { id, mode }) => {
  const workspace = visibleWorkspace($)

  if (!workspace || groupingLocked($.model)) {
    return $.model
  }

  const selected = selectedId($.queries.workspace, $.model, $.props.selected) ?? null
  const threads = shownSidebarOrder(workspace, $.model, selected)

  return $.evolve({ ...startPanel, selection: pickSelection(threads, $.model.selection, id, mode) })
})

const describeGroup = (
  $: AppUpdate,
  change: (
    editor: DescribedGroup,
  ) => Partial<Pick<DescribedGroup, 'name' | 'look' | 'category' | 'query'>>,
) => {
  const editor = describedGroup($.model.groupEditor)

  return editor && !$.model.groupPending
    ? $.evolve({ groupEditor: { ...editor, ...change(editor) } })
    : $.model
}

export const sidebarGroupUpdates = {
  ChangedGroupMenu: AppDef.update('ChangedGroupMenu', ($, { key, open, context }) =>
    $.evolve({ groupMenu: (current) => changedHeadingMenu(current, { key, context }, open) }),
  ),
  PickedGroupAction: pickedGroupAction,
  PickedSelection: pickedSelection,
  PickedRowGroup: AppDef.update('PickedRowGroup', ($, { id, action }) => {
    const workspace = visibleWorkspace($)

    if (!workspace || groupingLocked($.model)) {
      return $.evolve({ threadMenu: null })
    }

    const current = $.model.selection

    const selection = current?.expectedMemberships.some((row) => row.thread === id)
      ? current
      : pickSelection(workspace.threads, null, id, 'Toggle')

    return selection ? chooseGroup($, selection, action) : $.evolve({ threadMenu: null })
  }),
  ClearedSelection: AppDef.update('ClearedSelection', ($) =>
    $.evolve({ ...closePanel, selection: null }),
  ),
  RequestedSelectionGroup: AppDef.update('RequestedSelectionGroup', ($, { action }) =>
    $.model.selection ? chooseGroup($, $.model.selection, action) : $.model,
  ),
  DroppedThreads: AppDef.update('DroppedThreads', ($, drop) => {
    if (!acceptsDrops($.model)) {
      return $.model
    }

    return submitGroup($, {
      ...membershipRequest(drop),
      ...(drop.group ? { action: 'add', group: drop.group } : { action: 'remove' }),
    })
  }),
  ChoseDestination: AppDef.update('ChoseDestination', ($, { group }) => {
    const edit = $.model.groupEditor

    return edit?.mode === 'Move'
      ? submitGroup($, { ...membershipRequest(edit.selection), action: 'add', group })
      : $.model
  }),
  EditedGroupTitle: AppDef.update('EditedGroupTitle', ($, { name }) =>
    describeGroup($, () => ({ name })),
  ),
  PickedGroupGlyph: AppDef.update('PickedGroupGlyph', ($, { glyph }) =>
    describeGroup($, ({ look }) => ({ look: glyph && { ...look, glyph } })),
  ),
  PickedGroupColor: AppDef.update('PickedGroupColor', ($, { color }) =>
    describeGroup($, ({ look }) => {
      const glyph = look?.glyph ?? 'folder'

      return { look: color ? { glyph, color } : look && { glyph } }
    }),
  ),
  PickedGlyphCategory: AppDef.update('PickedGlyphCategory', ($, { category }) =>
    describeGroup($, () => ({ category, query: '' })),
  ),
  SearchedGlyphs: AppDef.update('SearchedGlyphs', ($, { query }) =>
    describeGroup($, () => ({ query })),
  ),
  SubmittedGroup: AppDef.update('SubmittedGroup', ($) => {
    const edit = $.model.groupEditor
    const request = edit && groupRequest(edit)

    return request ? submitGroup($, request) : $.model
  }),
  FailedGroupCopy: AppDef.update('FailedGroupCopy', ($) => $.evolve({ groupError: 'CopyDenied' })),
  ClosedGroupEditor: AppDef.update('ClosedGroupEditor', ($) => $.evolve(closePanel)),
  SettledGroupChange: AppDef.update('SettledGroupChange', ($, { sequence, error }) => {
    if (!$.model.groupPending || $.model.groupSequence !== sequence) {
      return $.model
    }

    const threadChanges = settledGroupMove($.model.threadChanges, sequence, error === null)

    return $.combine(
      ($) =>
        $.evolve({
          threadChanges,
          groupPending: false,
          groupError: error,
          ...(error === null && { groupEditor: null, selection: null }),
        }),
      ($) => finishedRoomLoss($, sequence, error === null),
    )
  }),
}
