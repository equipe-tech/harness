import type { BoardChannel } from '@harness/contracts/board-view'
import { RoomAction } from '@harness/contracts/room'
import type { RoomSummary } from '@harness/contracts/room'
import { Effect, Option, Record } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Renderer } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { pickedThread } from './app-thread-navigation.ts'
import { channelBoard } from './workspace/channel-attention.ts'
import { RoomHeading, TurnOnRoom } from './workspace/components/RoomPanel.ts'
import { roomPause } from './workspace/room-budget.ts'
import { blocksRoom, changeableRoom } from './workspace/room-changes.ts'
import { ChangeRoom } from './workspace/room-commands.ts'
import { onScreenChannel, onScreenRoom, roomKey } from './workspace/room-panel.ts'
import { openedChannel, openedRoom, shownBoard } from './workspace/worker-panel.ts'
import type { RoomTab, WorkerPanel } from './workspace/worker-panel.ts'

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

const channelPanel = (
  panel: WorkerPanel,
  target: RoomSummary,
  board: BoardChannel | undefined,
  tab: RoomTab | undefined,
  switched: RoomTab | undefined,
) =>
  board || (switched && shownBoard(panel))
    ? openedChannel(panel, target, tab)
    : openedRoom(panel, target)

const keepsTabs = (board: BoardChannel | undefined, switched: RoomTab | undefined) =>
  switched === 'Board' || (switched !== undefined && board !== undefined)

const opened = AppDef.update('OpenedRoom', ($, { project, group, from, tab }) => {
  const { workspace } = $.queries
  const { model } = $
  const target = { project, group }

  if (!AsyncResult.isSuccess(workspace) || workspace.value.rooms === undefined) {
    return model
  }

  const key = roomKey(target)
  const shown = onScreenChannel(model)
  const same = shown !== null && roomKey(shown) === key
  const board = channelBoard(workspace.value.rooms, target)
  const { rooms, workerPanel } = model
  const switched = same ? tab : undefined

  const next = $.evolve({
    workerPanel: channelPanel(workerPanel, target, board, tab, switched),
    panelOpen: false,
    inboxOpen: false,
    settings: null,
    groupMenu: null,
    palette: null,
    arrival: null,
    rooms: {
      ...rooms,
      ...(!switched && { origin: { from, key } }),
      menu: null,
      ...(!same && {
        question: 'First',
        answering: null,
        unfolded: null,
        finished: false,
        turningOff: null,
      }),
    },
  })

  return keepsTabs(board, switched) ? next : next.run(focusHeading())
})

type Rooms = AppModel['rooms']

const withChange = (rooms: Rooms, key: string, change: Rooms['changes'][string]) => ({
  ...rooms,
  changes: { ...rooms.changes, [key]: change },
})

const withoutChange = (rooms: Rooms, key: string) => ({
  ...rooms,
  changes: Record.remove(rooms.changes, key),
})

const busy = ({ model, queries: { room } }: Update, key: string) =>
  blocksRoom(model.rooms.changes[key], AsyncResult.isSuccess(room) ? room.value : undefined)

const changeRoom = ($: Update, key: string, action: RoomAction) => {
  const shown = changeableRoom($.model, $.queries, key)

  if (!shown || (action._tag === 'TurnOn') !== (shown.page._tag === 'Off')) {
    return $.model
  }

  const { rooms } = $.model
  const request = rooms.changeSequence + 1
  const pending = withChange(rooms, key, { request, action, error: null })

  return $.evolve({ rooms: { ...pending, changeSequence: request, menu: null } }).run(
    ChangeRoom.make({ ...shown.target, action }).pipe(
      Command.match({
        onSuccess: () => AppMessage.SettledRoomChange({ key, request, error: null }),
        onFailure: ({ reason }) => AppMessage.SettledRoomChange({ key, request, error: reason }),
      }),
    ),
  )
}

const pickedBudget = AppDef.update('PickedRoomBudget', ($, { key, room, hours }) => {
  const { room: watched } = $.queries
  const page = AsyncResult.isSuccess(watched) ? watched.value : undefined

  if (page?._tag !== 'Opened' || page.room !== room || !roomPause(page, $.model.sidebarNow)) {
    return $.model
  }

  return changeRoom(
    $,
    key,
    RoomAction.cases.SetBudget.make({
      room,
      budget: hours === null ? { preset: 'interactive' } : { preset: 'autonomous', hours },
    }),
  )
})

const pickedLimit = AppDef.update('PickedTeamLimit', ($, { key, room, percent }) => {
  const { room: watched } = $.queries
  const page = AsyncResult.isSuccess(watched) ? watched.value : undefined

  return page?._tag === 'Opened' && page.room === room
    ? changeRoom($, key, RoomAction.cases.SetLimit.make({ room, percent }))
    : $.model
})

const settings = new Set<RoomAction['_tag'] | undefined>(['SetBudget', 'SetLimit'])

const changedMenu = AppDef.update('ChangedRoomMenu', ($, { menu }) => {
  const { rooms } = $.model
  const target = onScreenRoom($.model)
  const key = target && roomKey(target)
  const change = key === null ? undefined : rooms.changes[key]
  const clear = menu && key && settings.has(change?.action._tag) && change?.error !== null

  return $.evolve({ rooms: { ...(clear ? withoutChange(rooms, key) : rooms), menu } })
})

const changedLimitSubmenu = AppDef.update('ChangedLimitSubmenu', ($, { room, open }) => {
  const { rooms } = $.model
  const { menu } = rooms
  const from = open ? 'Room' : 'RoomLimit'

  return menu?.room === room && menu.name === from
    ? $.evolve({ rooms: { ...rooms, menu: { room, name: open ? 'RoomLimit' : 'Room' } } })
    : $.model
})

const requestedOff = AppDef.update('RequestedRoomOff', ($, { key, room }) => {
  const { rooms } = $.model
  const page = changeableRoom($.model, $.queries, key)?.page

  return page?._tag === 'Opened' && page.room === room
    ? $.evolve({
        rooms: { ...withoutChange(rooms, key), turningOff: key, confirmedRoom: room, menu: null },
      })
    : $.model
})

const closedOff = AppDef.update('ClosedRoomOff', ($) => {
  const { rooms } = $.model
  const { turningOff } = rooms

  return turningOff && showing($.model, turningOff) && !busy($, turningOff)
    ? $.evolve({ rooms: { ...withoutChange(rooms, turningOff), turningOff: null } }).run(
        FocusRoomOptions.make({}),
      )
    : $.model
})

const confirmedOff = AppDef.update('ConfirmedRoomOff', ($, { key, room, sequence }) => {
  const { rooms } = $.model
  const action = RoomAction.cases.TurnOff.make({ room, sequence })

  if (rooms.turningOff !== key || busy($, key)) {
    return $.model
  }

  return rooms.confirmedRoom === room
    ? changeRoom($, key, action)
    : $.evolve({
        rooms: {
          ...withChange(rooms, key, { request: rooms.changeSequence, action, error: 'Changed' }),
          confirmedRoom: room,
        },
      })
})

const afterTurnOff = ({ queries: { room } }: Update) =>
  AsyncResult.isSuccess(room) && room.value._tag === 'Off' ? focusTurnOn() : focusHeading()

const settled = AppDef.update('SettledRoomChange', ($, { key, request, error }) => {
  const { rooms } = $.model
  const change = rooms.changes[key]

  if (change?.request !== request || change.error !== null) {
    return $.model
  }

  if (error !== null) {
    return $.evolve({ rooms: withChange(rooms, key, { ...change, error }) })
  }

  const close = change.action._tag === 'TurnOff' && rooms.turningOff === key

  const next = $.evolve({
    rooms: {
      ...withoutChange(rooms, key),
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
  const visible = showing($.model, key)
  const dialog = rooms.turningOff === key
  const clear = visible && rooms.changes[key]?.action._tag !== 'TurnOn'

  const next = $.evolve({
    rooms: {
      ...(clear ? withoutChange(rooms, key) : rooms),
      ...(dialog && { turningOff: null }),
      ...(visible && { menu: null, question: 'First', answering: null }),
    },
  })

  return dialog && visible ? next.run(focusTurnOn()) : next
})

export const roomPanelUpdates = {
  OpenedRoom: opened,
  SawRoomOn: AppDef.update('SawRoomOn', ($, { key, request }) => {
    const { rooms } = $.model
    const change = rooms.changes[key]

    return change?.request === request && change.action._tag === 'TurnOn'
      ? $.evolve({ rooms: withoutChange(rooms, key) })
      : $.model
  }),
  RequestedRoomOn: AppDef.update('RequestedRoomOn', ($, { key }) =>
    changeRoom($, key, RoomAction.cases.TurnOn.make({})),
  ),
  RequestedRoomOff: requestedOff,
  PickedRoomBudget: pickedBudget,
  PickedTeamLimit: pickedLimit,
  ChangedLimitSubmenu: changedLimitSubmenu,
  ClosedRoomOff: closedOff,
  ConfirmedRoomOff: confirmedOff,
  SettledRoomChange: settled,
  ChangedRoomMenu: changedMenu,
}
