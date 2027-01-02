import { ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Effect, Option, Schema } from 'effect'
import { Command, Component, Renderer } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import { hiddenSidebar } from './app-layout.ts'
import { selectedId } from './app-queries.ts'
import { focusThreadInput } from './app-side-chats.ts'
import { submitGroup, visibleWorkspace } from './app-sidebar-groups.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { submitPlacement } from './app-thread-placement.ts'
import { WorkspaceSidebar } from './workspace/components/Sidebar.ts'
import { endedRooms, showsRoomLoss } from './workspace/ended-rooms.ts'
import { settledGroupMove } from './workspace/group-moves.ts'
import { CountLostPosts } from './workspace/room-commands.ts'
import type { RoomLoss } from './workspace/room-panel.ts'
import { isReconnecting } from './workspace/workspace-connection.ts'

type Update = Parameters<typeof visibleWorkspace>[0]

const countRooms = ($: Update, loss: RoomLoss) => {
  const sequence = $.model.groupSequence + 1
  const { project } = loss.edit.request

  return $.evolve({
    groupSequence: sequence,
    groupPending: false,
    groupError: null,
    groupEditor: null,
    lifecycleBatch: null,
    groupMenu: null,
    threadMenu: null,
    rooms: { ...$.model.rooms, loss },
  }).run(
    CountLostPosts.make({ project, rooms: loss.rooms }).pipe(
      Command.match({
        onSuccess: (rooms) => AppMessage.CountedLostPosts({ sequence, rooms }),
        onFailure: () => AppMessage.FailedLostPosts({ sequence }),
      }),
    ),
  )
}

export const startedRoomLoss = (
  $: Update,
  edit: RoomLoss['edit'],
  workspace: NonNullable<ReturnType<typeof visibleWorkspace>>,
) => {
  const rooms = endedRooms(workspace, edit.request)

  return rooms.length === 0
    ? undefined
    : countRooms($, { edit, rooms, sending: false, error: null })
}

const currentLoss = ({ rooms, groupSequence }: AppModel, sequence: number) =>
  groupSequence === sequence ? rooms.loss : null

const checking = (loss: RoomLoss) => loss.rooms.some(({ posts }) => posts === null)

const close = ($: Update, error: AppModel['groupError']) =>
  $.evolve({
    groupError: error,
    groupEditor: null,
    rooms: { ...$.model.rooms, loss: null },
  })

const send = ($: Update, loss: RoomLoss) => {
  const deletesRooms = loss.rooms.flatMap(({ group, room, posts }) =>
    room === null || posts === null ? [] : [{ group, room, sequence: posts }],
  )

  if (deletesRooms.length !== loss.rooms.length || !Arr.isReadonlyArrayNonEmpty(deletesRooms)) {
    return $.model
  }

  const workspace = visibleWorkspace($)

  if (!workspace) {
    return close($, 'Unavailable')
  }

  const { edit } = loss
  const sending = { ...loss, sending: true }

  return $.combine(
    ($) => close($, null),
    ($) =>
      edit._tag === 'Group'
        ? submitGroup($, { ...edit.request, deletesRooms }, sending)
        : submitPlacement($, workspace, { ...edit.request, deletesRooms }, sending),
  )
}

const counted = AppDef.update('CountedLostPosts', ($, { sequence, rooms }) => {
  const loss = currentLoss($.model, sequence)

  if (!loss || !checking(loss)) {
    return $.model
  }

  if (
    rooms.length !== loss.rooms.length ||
    rooms.some(
      ({ group, room, posts }, i) =>
        room === null || posts === null || group !== loss.rooms[i]?.group,
    )
  ) {
    return close($, 'RoomCheck')
  }

  const ready = { ...loss, rooms }
  const { edit } = loss

  if (!showsRoomLoss(ready) && !(edit._tag === 'Group' && edit.request.action === 'ungroup')) {
    return send($, ready)
  }

  return $.evolve({ rooms: { ...$.model.rooms, loss: ready } })
})

const refused = AppDef.update('RefusedRoomLoss', ($, { sequence }) => {
  const loss = currentLoss($.model, sequence)

  if (!loss?.sending) {
    return $.model
  }

  const rooms = loss.rooms.map((room) => ({ ...room, room: null, posts: null }))

  return $.combine(
    ($) => $.evolve({ threadChanges: settledGroupMove($.model.threadChanges, sequence, false) }),
    ($) => countRooms($, { edit: loss.edit, rooms, sending: false, error: 'Changed' }),
  )
})

export const FocusMovedRow = Command.make(
  'workspace/FocusMovedRow',
  { args: { thread: Schema.NullOr(ThreadId), fallback: Schema.Boolean } },
  ({ thread, fallback }) =>
    Effect.gen(function* () {
      if (fallback) {
        yield* HtmlCommand.WaitForPaint.make({}).effect
      }

      const result = yield* Renderer.Refs.use((refs) => refs.lookup(WorkspaceSidebar))

      if (Option.isNone(result)) {
        return Component.noop
      }

      const sidebar = result.value
      const { activeElement, body } = sidebar.ownerDocument

      if (fallback && activeElement !== body) {
        return Component.noop
      }

      const selection = fallback
        ? sidebar.querySelector<HTMLElement>('.selection-bar [aria-haspopup="menu"]')
        : null

      const row =
        thread === null
          ? null
          : sidebar.querySelector<HTMLElement>(
              `[data-window-key="thread:${CSS.escape(thread)}"] .thread-row`,
            )

      const target = selection ?? row ?? sidebar

      target.focus()

      return Component.noop
    }),
)

const focusAfterLoss = ($: Update, { edit }: RoomLoss, fallback: boolean) => {
  const { model, queries, props } = $
  const id = selectedId(queries.workspace, model, props.selected)

  if (hiddenSidebar(model) && id) {
    return focusThreadInput($, id)
  }

  const thread =
    edit._tag === 'Group' ? edit.request.threads?.[0] : edit.request.expectedMemberships[0]?.thread

  return FocusMovedRow.make({ thread: thread ?? null, fallback })
}

export const finishedRoomLoss = ($: Update, sequence: number | undefined, success: boolean) => {
  const loss = sequence !== undefined && currentLoss($.model, sequence)

  if (!loss || !loss.sending) {
    return $.model
  }

  const finished = $.evolve({
    rooms: { ...$.model.rooms, loss: null },
    ...(success && { selection: null }),
  })

  return showsRoomLoss(loss) ? finished.run(focusAfterLoss($, loss, !success)) : finished
}

export const roomLossUpdates = {
  CountedLostPosts: counted,
  FailedLostPosts: AppDef.update('FailedLostPosts', ($, { sequence }) => {
    const loss = currentLoss($.model, sequence)

    return loss && checking(loss) ? close($, 'RoomCheck') : $.model
  }),
  ConfirmedRoomLoss: AppDef.update('ConfirmedRoomLoss', ($, { sequence }) => {
    const loss = currentLoss($.model, sequence)

    if (
      !loss ||
      loss.sending ||
      checking(loss) ||
      (isReconnecting($.queries.workspace) && showsRoomLoss(loss))
    ) {
      return $.model
    }

    return send($, loss)
  }),
  ClosedRoomLoss: AppDef.update('ClosedRoomLoss', ($, { sequence }) => {
    const loss = currentLoss($.model, sequence)

    if (!loss || loss.sending) {
      return $.model
    }

    const closed = close($, null)

    return showsRoomLoss(loss) && (loss.error === 'Changed' || $.model.selection !== null)
      ? closed.run(focusAfterLoss($, loss, true))
      : closed
  }),
  RefusedRoomLoss: refused,
}
