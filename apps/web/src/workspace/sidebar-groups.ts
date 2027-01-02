import { GroupLook, groupLook, GroupThreads, ThreadGroup } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { PlacementSide, PlaceThreads, ThreadPositions } from '@harness/contracts/thread-placement'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Equal, Schema, Struct } from 'effect'

import { GlyphCategory, GroupColor, GroupGlyph } from './group-looks.ts'
import { selectableThread, SidebarSelection } from './sidebar-selection.ts'

export const currentGroup = (
  threads: ReadonlyArray<ThreadSummary>,
  project: string | null,
  group: string,
) =>
  threads.find(
    (thread) =>
      thread.project === project && thread.group?.id === group && selectableThread(thread),
  )?.group

export const completedGroupIds = (
  completed: ReadonlyArray<ThreadSummary>,
  project: string,
  group: string | null,
) =>
  completed
    .values()
    .filter((row) => row.project === project && row.group?.id === group && selectableThread(row))
    .map(({ id }) => id)
    .toArray()

const GroupLifecycle = Schema.Literals(['Complete', 'Snooze', 'Never', 'Inherit'])

export const groupLifecycle = Schema.is(GroupLifecycle)

export const GroupAction = Schema.Literals([
  ...GroupLifecycle.literals,
  'ArchiveCompleted',
  'New',
  'CopyReference',
  'Edit',
  'Select',
  'Ungroup',
  'Move',
  'Pin',
  'Unpin',
  'MarkRead',
  'MarkUnread',
])

export type GroupAction = typeof GroupAction.Type

const descriptionFields = {
  name: Schema.String,
  look: Schema.NullOr(GroupLook),
  category: GlyphCategory,
  query: Schema.String,
}

export const groupDescription = (group?: typeof ThreadGroup.Type) => ({
  name: group?.name ?? '',
  look: group ? groupLook(group) : null,
  category: 'All' as const,
  query: '',
})

const GroupEditor = Schema.Union([
  Schema.Struct({ mode: Schema.Literal('Move'), selection: SidebarSelection }),
  Schema.Struct({
    mode: Schema.Literal('Create'),
    selection: SidebarSelection,
    ...descriptionFields,
  }),
  Schema.Struct({
    mode: Schema.Literal('Edit'),
    project: Schema.String,
    original: ThreadGroup,
    ...descriptionFields,
  }),
  Schema.Struct({
    mode: Schema.Literal('Ungroup'),
    project: Schema.String,
    original: ThreadGroup,
    threads: Schema.Array(ThreadId),
  }),
])

export type GroupEditor = typeof GroupEditor.Type

export type DescribedGroup = Extract<GroupEditor, { mode: 'Create' | 'Edit' }>

export const describedGroup = (editor: GroupEditor | null): DescribedGroup | null =>
  editor?.mode === 'Create' || editor?.mode === 'Edit' ? editor : null

const GroupFailure = Schema.Union([
  WorkspaceError.fields.reason,
  Schema.Literals(['CopyDenied', 'RoomCheck', 'SelectionChanged', 'LastOfTeam']),
])

export const groupErrorText = (error: typeof GroupFailure.Type) => {
  switch (error) {
    case 'InvalidSettings':
      return 'Group membership or name changed. Review the threads and try again.'
    case 'RoomCheck':
      return 'Could not check the room, so nothing changed. Try again.'
    case 'LastOfTeam':
      return 'The last thread cannot leave a group with a board. Delete that group instead.'
    case 'SelectionChanged':
      return 'Threads changed. Nothing was submitted. Try again.'
    case 'CopyDenied':
      return 'Could not copy to the clipboard.'
    default:
      return 'Could not update this group. Try again.'
  }
}

const membershipFields = {
  project: GroupThreads.fields.project,
  expectedMemberships: SidebarSelection.fields.expectedMemberships,
}

export const sidebarGroupMessages = {
  ChangedGroupMenu: { key: Schema.String, open: Schema.Boolean, context: Schema.Boolean },
  PickedGroupAction: {
    project: Schema.String,
    group: Schema.String,
    action: GroupAction,
    ids: Schema.optionalKey(Schema.Array(ThreadId)),
  },
  PickedRowGroup: { id: ThreadId, action: Schema.Literals(['Move', 'Remove']) },
  PickedSelection: { id: ThreadId, mode: Schema.Literals(['Toggle', 'Range']) },
  ClearedSelection: {},
  RequestedSelectionGroup: { action: Schema.Literals(['Move', 'Create', 'Remove']) },
  DroppedThreads: {
    ...membershipFields,
    group: Schema.optionalKey(Schema.NullOr(ThreadGroup.fields.id)),
    place: Schema.optionalKey(Schema.Struct(Struct.pick(PlaceThreads.fields, ['anchor', 'side']))),
  },
  MovedThread: { id: ThreadId, side: PlacementSide },
  SettledThreadPlacement: {
    operation: Schema.Natural,
    positions: ThreadPositions,
    lossSequence: Schema.optionalKey(Schema.Natural),
    error: Schema.NullOr(Schema.Union([WorkspaceError.fields.reason, Schema.Literal('Changed')])),
  },
  ChoseDestination: { group: ThreadGroup.fields.id },
  EditedGroupTitle: { name: Schema.String },
  PickedGroupGlyph: { glyph: Schema.NullOr(GroupGlyph) },
  PickedGroupColor: { color: Schema.NullOr(GroupColor) },
  PickedGlyphCategory: { category: GlyphCategory },
  SearchedGlyphs: { query: Schema.String },
  SubmittedGroup: {},
  FailedGroupCopy: {},
  ClosedGroupEditor: {},
  SettledGroupChange: {
    sequence: Schema.Natural,
    error: Schema.NullOr(WorkspaceError.fields.reason),
  },
}

export const HeadingMenu = Schema.Struct({ key: Schema.String, context: Schema.Boolean })

export type HeadingMenu = typeof HeadingMenu.Type

export const changedHeadingMenu = (
  current: HeadingMenu | null,
  { key, context }: HeadingMenu,
  open: boolean,
) => {
  if (open) {
    return { key, context }
  }

  return current?.key === key ? null : current
}

export const sidebarGroupFields = {
  selection: Schema.NullOr(SidebarSelection),
  groupMenu: Schema.NullOr(HeadingMenu),
  groupEditor: Schema.NullOr(GroupEditor),
  groupSequence: Schema.Natural,
  groupPending: Schema.Boolean,
  groupError: Schema.NullOr(GroupFailure),
}

export const initialSidebarGroups = {
  selection: null,
  groupMenu: null,
  groupEditor: null,
  groupSequence: 0,
  groupPending: false,
  groupError: null,
}

export const validGroupName = Schema.is(ThreadGroup.fields.name)

export const membershipRequest = ({
  project,
  expectedMemberships,
}: Pick<SidebarSelection, 'project' | 'expectedMemberships'>): Pick<
  typeof GroupThreads.Type,
  'project' | 'expectedMemberships' | 'threads'
> => ({
  project,
  expectedMemberships,
  threads: expectedMemberships.map(({ thread }) => thread),
})

export const groupRequest = (edit: GroupEditor): typeof GroupThreads.Type | undefined => {
  switch (edit.mode) {
    case 'Move':
      return undefined
    case 'Ungroup':
      return {
        project: edit.project,
        action: 'ungroup',
        group: edit.original.id,
        threads: edit.threads,
        name: edit.original.name,
      }
    case 'Create':
    case 'Edit': {
      const name = edit.name.trim()

      if (!validGroupName(name)) {
        return undefined
      }

      if (edit.mode === 'Create') {
        return {
          ...membershipRequest(edit.selection),
          action: 'create',
          name,
          ...(edit.look && { look: edit.look }),
        }
      }

      const { project, original, look } = edit
      const expectedLook = groupLook(original)

      return {
        project,
        action: 'rename',
        group: original.id,
        expectedName: original.name,
        name,
        ...(!Equal.equals(expectedLook, look) && { look, expectedLook }),
      }
    }
  }
}
