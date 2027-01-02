import type { ThreadId } from '@harness/contracts/ids'
import type { PlaceThreads as Placement } from '@harness/contracts/thread-placement'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import { finishedRoomLoss, roomLossUpdates, startedRoomLoss } from './app-room-loss.ts'
import {
  acceptsDrops,
  groupingLocked,
  sidebarGroupUpdates,
  visibleWorkspace,
} from './app-sidebar-groups.ts'
import { AppMessage } from './app-state.ts'
import { startedTeamPrompt } from './app-team-prompt.ts'
import { bulkTargets } from './workspace/bulk-threads.ts'
import type { RoomLoss } from './workspace/room-panel.ts'
import { currentGroup } from './workspace/sidebar-groups.ts'
import { projectGroups, sidebarLists, sidebarSelected } from './workspace/sidebar-order.ts'
import { selectableThread } from './workspace/sidebar-selection.ts'
import { placedThreads } from './workspace/thread-arrangement.ts'
import { placementOrigin, startedThreadChange, supersedesMove } from './workspace/thread-changes.ts'
import { PlaceThreads, threadNeighbors } from './workspace/thread-placement.ts'

type Workspace = NonNullable<ReturnType<typeof visibleWorkspace>>

type Request = typeof Placement.Type

const destination = (workspace: Workspace, { project, group }: Request) => {
  if (group === undefined || group === null) {
    return { group }
  }

  const found = currentGroup(workspace.threads, project, group)

  return found && { group: found }
}

const accepted = ($: AppUpdate, workspace: Workspace, request: Request) => {
  const { project, expectedMemberships, anchor } = request

  return (
    bulkTargets(workspace, $.model, { project, expectedMemberships, anchor }) !== null &&
    workspace.threads.some(
      (row) => row.id === anchor && row.project === project && selectableThread(row),
    )
  )
}

const unchanged = ({ threads }: Workspace, request: Request) => {
  const { expectedMemberships, group, anchor, side } = request
  const ids = new Set<string>(expectedMemberships.map(({ thread }) => thread))

  return (
    (group === undefined || expectedMemberships.every((member) => member.group === group)) &&
    placedThreads(threads, ids, anchor, side).every((row, index) => row === threads[index])
  )
}

export const submitPlacement = (
  $: AppUpdate,
  workspace: Workspace,
  request: Request,
  confirmed?: RoomLoss,
) => {
  const target = destination(workspace, request)

  if (!target || !accepted($, workspace, request)) {
    return $.evolve({ groupError: 'InvalidSettings' })
  }

  if (unchanged(workspace, request)) {
    return $.model
  }

  const edit = { _tag: 'Place', request } as const

  const count =
    !confirmed && (startedTeamPrompt($, edit, workspace) ?? startedRoomLoss($, edit, workspace))

  if (count) {
    return count
  }

  const receipt = confirmed ? { lossSequence: $.model.groupSequence } : {}
  const { anchor, side } = request
  const operation = $.model.threadChangeSequence + 1

  const moved = new Set<string>(request.expectedMemberships.map(({ thread }) => thread))

  const changes = workspace.threads
    .filter(({ id }) => moved.has(id))
    .reduce(
      (state, row) =>
        startedThreadChange(state, row.id, {
          _tag: 'Place',
          operation,
          anchor,
          side,
          previous: placementOrigin($.model.threadChanges, row),
          position: null,
          ...(target.group !== undefined && { group: target.group }),
        }),
      {
        threadChanges: $.model.threadChanges,
        threadChangeSequence: $.model.threadChangeSequence,
      },
    )

  return $.evolve({
    ...changes,
    rooms: { ...$.model.rooms, loss: confirmed ?? null },
    groupError: null,
    threadActionFailure: null,
  }).run(
    PlaceThreads.make(request).pipe(
      Command.match({
        onSuccess: (positions) =>
          AppMessage.SettledThreadPlacement({ ...receipt, operation, positions, error: null }),
        onFailure: (error) =>
          AppMessage.SettledThreadPlacement({
            ...receipt,
            operation,
            positions: [],
            error:
              error._tag === 'WorkspaceError'
                ? error.reason
                : error.reason === 'Changed' && confirmed
                  ? 'Changed'
                  : 'InvalidSettings',
          }),
      }),
    ),
  )
}

const shownSections = ($: AppUpdate, workspace: Workspace) => {
  const { model, props, queries } = $
  const selected = selectedId(queries.workspace, model, props.selected) ?? null
  const { live } = sidebarLists(workspace, model.archives)

  return projectGroups(live, false, model.collapsed, sidebarSelected({ ...model, selected }, false))
}

type Changes = AppUpdate['model']['threadChanges']

const placedBy = ({ edit }: Changes[number], operation: number) =>
  edit._tag === 'Place' && edit.operation === operation

const failedThread = (changes: Changes, operation: number) =>
  changes.find(
    (change) =>
      placedBy(change, operation) && !changes.some((later) => supersedesMove(later, change)),
  )?.id

const settledPlacement = (
  changes: Changes,
  operation: number,
  positions: ReadonlyMap<ThreadId, number>,
): Changes =>
  changes.flatMap((change) => {
    const { edit, id, overlay } = change
    const position = positions.get(id)

    if (edit._tag !== 'Place') {
      return [change]
    }

    if (edit.operation === operation) {
      return overlay && position !== undefined
        ? [{ ...change, sending: false, edit: { ...edit, position } }]
        : []
    }

    return edit.operation > operation && edit.previous !== null && position !== undefined
      ? [{ ...change, edit: { ...edit, previous: [...edit.previous, position] } }]
      : [change]
  })

export const threadPlacementUpdates = {
  DroppedThreads: AppDef.update('DroppedThreads', ($, drop) => {
    const { place, project, expectedMemberships, group } = drop

    if (!place) {
      return sidebarGroupUpdates.DroppedThreads($, drop)
    }

    const workspace = visibleWorkspace($)

    if (!workspace || groupingLocked($.model) || !acceptsDrops($.model)) {
      return $.model
    }

    return $.combine(
      ($) =>
        submitPlacement($, workspace, {
          project,
          expectedMemberships,
          ...place,
          ...(group !== undefined && { group }),
        }),
      ($) => ($.model.rooms.loss || $.model.rooms.team ? $.model : $.evolve({ selection: null })),
    )
  }),
  MovedThread: AppDef.update('MovedThread', ($, { id, side }) => {
    const workspace = visibleWorkspace($)
    const row = workspace?.threads.find((thread) => thread.id === id)

    if (!workspace || !row || groupingLocked($.model)) {
      return $.evolve({ threadMenu: null })
    }

    const anchor: ThreadId | undefined = threadNeighbors(shownSections($, workspace), row)[side]

    return $.combine(
      ($) => $.evolve({ threadMenu: null }),
      ($) =>
        anchor === undefined
          ? $.model
          : submitPlacement($, workspace, {
              project: row.project,
              expectedMemberships: [{ thread: id, group: row.group?.id ?? null }],
              anchor,
              side,
            }),
    )
  }),
  SettledThreadPlacement: AppDef.update(
    'SettledThreadPlacement',
    ($, { operation, positions, error, lossSequence }) => {
      const changes = $.model.threadChanges
      const saved = new Map(positions.map(({ thread, position }) => [thread, position]))

      const threadChanges = settledPlacement(changes, operation, saved)

      if (error === 'Changed') {
        return lossSequence === undefined
          ? $.model
          : $.combine(
              ($) => $.evolve({ threadChanges }),
              ($) =>
                roomLossUpdates.RefusedRoomLoss(
                  $,
                  AppMessage.RefusedRoomLoss({ sequence: lossSequence }),
                ),
            )
      }

      const failed = error === null ? undefined : failedThread(changes, operation)

      return $.combine(
        ($) =>
          $.evolve({
            threadChanges,
            ...(failed !== undefined && {
              threadActionFailure: { id: failed, action: 'Place', reason: error },
            }),
          }),
        ($) => finishedRoomLoss($, lossSequence, error === null),
      )
    },
  ),
}
