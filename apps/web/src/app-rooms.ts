import { RoomAction } from '@harness/contracts/room'
import { Effect, Equal, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Renderer } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { pickedThread } from './app-thread-navigation.ts'
import { roomReconnecting } from './workspace/components/RoomMembers.ts'
import { RoomHeading, TurnOnRoom } from './workspace/components/RoomPanel.ts'
import { roomPause } from './workspace/room-budget.ts'
import { ChangeRoom } from './workspace/room-commands.ts'
import { roomMembers } from './workspace/room-members.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'
import { openedRoom } from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

type Update = Parameters<typeof pickedThread>[0]

const showing = (model: AppModel, key: string) => {
  const target = onScreenRoom(model)

  return target !== null && roomKey(target) === key
}

const focusHeading = () => HtmlCommand.focus(RoomHeading, () => Component.noop)

const FocusRoomOptions = Command.make('workspace/FocusRoomOptions', {}, () =>
  Renderer.Refs.use((refs) => refs.lookup(RoomHeading)).pipe(
    Effect.map((heading) => {
      if (Option.isSome(heading)) {
        const options = heading.value
          .closest('.worker-panel')
          ?.querySelector<HTMLButtonElement>('.room-headline button[aria-haspopup="menu"]:enabled')

        const target = options ?? heading.value

        target.focus({ preventScroll: true })
      }

      return Component.noop
    }),
  ),
)

const focusTurnOn = () => HtmlCommand.focus(TurnOnRoom, () => Component.noop)

const opened = AppDef.update('OpenedRoom', ($, { project, group, from }) => {
  const { workspace } = $.queries
  const { model } = $
  const target = { project, group }

  if (!AsyncResult.isSuccess(workspace) || workspace.value.rooms === undefined) {
    return model
  }

  const key = roomKey(target)
  const same = showing(model, key)
  const { rooms } = model

  return $.evolve({
    workerPanel: openedRoom(model.workerPanel, target),
    panelOpen: false,
    inboxOpen: false,
    settings: null,
    groupMenu: null,
    palette: null,
    arrival: null,
    rooms: {
      ...rooms,
      origin: { from, key },
      menu: null,
      ...(!same && {
        question: 'First',
        answering: null,
        unfolded: null,
        finished: false,
        turningOff: null,
      }),
    },
  }).run(focusHeading())
})

const busy = ({ change }: AppModel['rooms'], key: string, page?: WatchedRoom) => {
  if (change?.key !== key || change.error !== null) {
    return false
  }

  const { action } = change

  return (
    action._tag !== 'SetBudget' || !page || (page._tag === 'Opened' && action.room === page.room)
  )
}

const editable = ({ model, queries }: Update, key: string) => {
  const { room } = queries
  const workspace = connectedWorkspace(queries.workspace)
  const target = onScreenRoom(model)

  if (!target || roomKey(target) !== key || !AsyncResult.isSuccess(room) || room.waiting) {
    return undefined
  }

  if (
    workspace?.value.rooms === undefined ||
    roomReconnecting(queries) ||
    !roomMembers(workspace.value.threads, target, model.archives).length
  ) {
    return undefined
  }

  return busy(model.rooms, key, room.value) ? undefined : { target, page: room.value }
}

const changeRoom = ($: Update, key: string, action: RoomAction) => {
  const shown = editable($, key)

  if (!shown || (action._tag === 'TurnOn') !== (shown.page._tag === 'Off')) {
    return $.model
  }

  const change = { key, action, error: null }

  return $.evolve({ rooms: { ...$.model.rooms, change, menu: null } }).run(
    ChangeRoom.make({ ...shown.target, action }).pipe(
      Command.match({
        onSuccess: () => AppMessage.SettledRoomChange(change),
        onFailure: ({ reason }) => AppMessage.SettledRoomChange({ ...change, error: reason }),
      }),
    ),
  )
}

const pickedBudget = AppDef.update('PickedRoomBudget', ($, { key, hours }) => {
  const { room } = $.queries
  const page = AsyncResult.isSuccess(room) ? room.value : undefined

  if (page?._tag !== 'Opened' || !roomPause(page, $.model.sidebarNow)) {
    return $.model
  }

  return changeRoom(
    $,
    key,
    RoomAction.cases.SetBudget.make({
      room: page.room,
      budget: hours === null ? { preset: 'interactive' } : { preset: 'autonomous', hours },
    }),
  )
})

const changedMenu = AppDef.update('ChangedRoomMenu', ($, { menu }) => {
  const { rooms } = $.model
  const { change } = rooms
  const clear = menu && change?.action._tag === 'SetBudget' && change.error !== null

  return $.evolve({ rooms: { ...rooms, menu, ...(clear && { change: null }) } })
})

const requestedOff = AppDef.update('RequestedRoomOff', ($, { key }) => {
  const { rooms } = $.model
  const page = editable($, key)?.page

  return page?._tag === 'Opened'
    ? $.evolve({
        rooms: { ...rooms, turningOff: key, confirmedRoom: page.room, menu: null, change: null },
      })
    : $.model
})

const closedOff = AppDef.update('ClosedRoomOff', ($) => {
  const { rooms } = $.model
  const { turningOff } = rooms

  return turningOff && showing($.model, turningOff) && !busy(rooms, turningOff)
    ? $.evolve({ rooms: { ...rooms, turningOff: null, change: null } }).run(
        FocusRoomOptions.make({}),
      )
    : $.model
})

const confirmedOff = AppDef.update('ConfirmedRoomOff', ($, { key, room, sequence }) => {
  const { rooms } = $.model
  const action = RoomAction.cases.TurnOff.make({ room, sequence })

  if (rooms.turningOff !== key || busy(rooms, key)) {
    return $.model
  }

  return rooms.confirmedRoom === room
    ? changeRoom($, key, action)
    : $.evolve({
        rooms: { ...rooms, confirmedRoom: room, change: { key, action, error: 'Changed' } },
      })
})

const afterTurnOff = ({ queries: { room } }: Update) =>
  AsyncResult.isSuccess(room) && room.value._tag === 'Off' ? focusTurnOn() : focusHeading()

const settled = AppDef.update('SettledRoomChange', ($, { key, action, error }) => {
  const { rooms } = $.model
  const { change } = rooms

  if (change?.key !== key || change.error !== null || !Equal.equals(change.action, action)) {
    return $.model
  }

  if (error !== null) {
    return $.evolve({ rooms: { ...rooms, change: { key, action, error } } })
  }

  const close = action._tag === 'TurnOff' && rooms.turningOff === key

  const next = $.evolve({
    rooms: {
      ...rooms,
      change: null,
      ...(close && { turningOff: null }),
    },
  })

  return close && showing($.model, key) ? next.run(afterTurnOff($)) : next
})

export const roomTurnedOff = AppDef.update('CaughtUpRoom', ($, { key, total }) => {
  if (total !== null) {
    return $.model
  }

  const { rooms } = $.model
  const { change } = rooms
  const visible = showing($.model, key)
  const dialog = rooms.turningOff === key
  const clear = change?.key === key && change.action._tag !== 'TurnOn'

  const next = $.evolve({
    rooms: {
      ...rooms,
      ...(dialog && { turningOff: null }),
      ...(clear && { change: null }),
      ...(visible && { menu: null, question: 'First', answering: null }),
    },
  })

  return dialog && visible ? next.run(focusTurnOn()) : next
})

export const roomPanelUpdates = {
  OpenedRoom: opened,
  RequestedRoomOn: AppDef.update('RequestedRoomOn', ($, { key }) =>
    changeRoom($, key, RoomAction.cases.TurnOn.make({})),
  ),
  RequestedRoomOff: requestedOff,
  PickedRoomBudget: pickedBudget,
  ClosedRoomOff: closedOff,
  ConfirmedRoomOff: confirmedOff,
  SettledRoomChange: settled,
  ChangedRoomMenu: changedMenu,
}
