import type { ThreadId } from '@harness/contracts/ids'
import type { PlaceThreads as Placement } from '@harness/contracts/thread-placement'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import {
  acceptsDrops,
  groupingLocked,
  sidebarGroupUpdates,
  visibleWorkspace,
} from './app-sidebar-groups.ts'
import { AppMessage } from './app-state.ts'
import { bulkTargets } from './workspace/bulk-threads.ts'
import { currentGroup } from './workspace/sidebar-groups.ts'
import { sidebarLists } from './workspace/sidebar-order.ts'
import { selectableThread } from './workspace/sidebar-selection.ts'
import { placedThreads } from './workspace/thread-arrangement.ts'
import { startedThreadChange } from './workspace/thread-changes.ts'
import { PlaceThreads, threadNeighbors } from './workspace/thread-placement.ts'

type Update = Parameters<typeof visibleWorkspace>[0]

type Workspace = NonNullable<ReturnType<typeof visibleWorkspace>>

type Request = typeof Placement.Type

const destination = (workspace: Workspace, { project, group }: Request) => {
  if (group === undefined || group === null) {
    return { group }
  }

  const found = currentGroup(workspace.threads, project, group)

  return found && { group: found }
}

const accepted = ($: Update, workspace: Workspace, request: Request) => {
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

const submitPlacement = ($: Update, workspace: Workspace, request: Request) => {
  const target = destination(workspace, request)

  if (!target || !accepted($, workspace, request)) {
    return $.evolve({ groupError: 'InvalidSettings' })
  }

  if (unchanged(workspace, request)) {
    return $.model
  }

  const { anchor, side } = request
  const operation = $.model.threadChangeSequence + 1

  const changes = request.expectedMemberships.reduce(
    (state, { thread }) =>
      startedThreadChange(state, thread, {
        _tag: 'Place',
        operation,
        anchor,
        side,
        position: null,
        ...(target.group !== undefined && { group: target.group }),
      }),
    {
      threadChanges: $.model.threadChanges,
      threadChangeSequence: $.model.threadChangeSequence,
    },
  )

  return $.evolve({ ...changes, groupError: null, threadActionFailure: null }).run(
    PlaceThreads.make(request).pipe(
      Command.match({
        onSuccess: (positions) =>
          AppMessage.SettledThreadPlacement({ operation, positions, error: null }),
        onFailure: ({ reason }) =>
          AppMessage.SettledThreadPlacement({ operation, positions: [], error: reason }),
      }),
    ),
  )
}

const failedThread = (changes: Update['model']['threadChanges'], operation: number) =>
  changes.find(({ edit }) => edit._tag === 'Place' && edit.operation === operation)?.id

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
      ($) => $.evolve({ selection: null }),
      ($) =>
        submitPlacement($, workspace, {
          project,
          expectedMemberships,
          ...place,
          ...(group !== undefined && { group }),
        }),
    )
  }),
  MovedThread: AppDef.update('MovedThread', ($, { id, side }) => {
    const workspace = visibleWorkspace($)
    const row = workspace?.threads.find((thread) => thread.id === id)

    if (!workspace || !row || groupingLocked($.model)) {
      return $.evolve({ threadMenu: null })
    }

    const { live } = sidebarLists(workspace, $.model.archives)
    const anchor: ThreadId | undefined = threadNeighbors(live, row)[side]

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
    ($, { operation, positions, error }) => {
      const changes = $.model.threadChanges
      const saved = new Map(positions.map(({ thread, position }) => [thread, position]))

      const threadChanges = changes.flatMap((change) => {
        const { edit, id, overlay } = change

        if (edit._tag !== 'Place' || edit.operation !== operation) {
          return [change]
        }

        const position = saved.get(id)

        return overlay && position !== undefined
          ? [{ ...change, sending: false, edit: { ...edit, position } }]
          : []
      })

      const failed = error === null ? undefined : failedThread(changes, operation)

      return $.evolve({
        threadChanges,
        ...(failed !== undefined && {
          threadActionFailure: { id: failed, action: 'Place' as const, reason: error },
        }),
      })
    },
  ),
}
