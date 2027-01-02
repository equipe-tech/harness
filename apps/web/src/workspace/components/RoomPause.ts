import type { RoomId } from '@harness/contracts/room'
import { AsyncResult } from 'effect/reactivity'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { channelBoard } from '../channel-attention.ts'
import { roomPause, roomPauseTime } from '../room-budget.ts'
import { changeableRoom } from '../room-changes.ts'
import { roomBudgetFailureText } from '../room-failure.ts'
import { choiceMenu, choiceSections } from './ChoiceMenu.ts'
import type { Choice } from './ChoiceMenu.ts'

type Pause = ReturnType<typeof roomPause>

type Choices = ReadonlyArray<Choice<typeof AppMessage.Type>>

const durations = [
  { hours: null, label: '32 runs without you' },
  { hours: 1, label: '1 hour or 512 runs' },
  { hours: 4, label: '4 hours or 512 runs' },
  { hours: 8, label: '8 hours or 512 runs' },
  { hours: 24, label: '24 hours or 512 runs' },
  { hours: 72, label: '3 days or 512 runs' },
  { hours: 168, label: '7 days or 512 runs' },
]

const pauseChoices = (key: string, room: RoomId, pause: Pause, disabled: boolean): Choices => {
  if (!pause) {
    return []
  }

  const { used, limit } = pause.budget
  const group = pause.paused ? 'Pause again after' : `Pause after · now ${used} of ${limit} runs`

  return durations.map(({ hours, label }) => ({
    value: hours === null ? 'interactive' : String(hours),
    group,
    label,
    disabled,
    message: AppMessage.PickedRoomBudget({ key, room, hours }),
  }))
}

const limitPercents = [50, 60, 70, 80, 90, 95]

const limitChoices = (
  { workspace, target, state, key }: RoomView,
  room: RoomId,
  disabled: boolean,
): Choices => {
  const board = channelBoard(workspace.rooms, target)

  if (board?.room !== room) {
    return []
  }

  const current = board.limit?.percent ?? null
  const label = current === null ? 'Pause at plan limit' : `Pause at ${current}% of plan limit`

  const choice = (percent: number | null) => ({
    value: `limit-${percent ?? 'off'}`,
    group: 'Use of your whole account',
    label: percent === null ? 'Off' : `${percent}% used`,
    ...(percent === current && { icon: 'check' as const }),
    disabled,
    message: AppMessage.PickedTeamLimit({ key, room, percent }),
  })

  return [
    {
      value: 'PlanLimit',
      label,
      submenu: {
        open: state.rooms.menu?.room === room && state.rooms.menu.name === 'RoomLimit',
        changed: (open) => AppMessage.ChangedLimitSubmenu({ room, open }),
        choices: [null, ...limitPercents].map(choice),
      },
    },
  ]
}

const headerPhrase = (pause: Pause, pending: boolean, now: number | null) => {
  if (pending) {
    return 'Saving…'
  }

  if (pause?.paused) {
    return 'Paused'
  }

  const deadline = pause?.budget.deadline

  return deadline === undefined ? undefined : `Pauses by ${roomPauseTime(deadline, now)}`
}

const pauseMessage = ({ paused, budget }: NonNullable<Pause>) =>
  paused === 'Deadline'
    ? 'The time you chose is over. Agent posts start no runs until you choose Continue.'
    : `Agent posts started ${budget.limit} runs without you and now start none. Post here to continue.`

const pausedNote = (h: H, pause: NonNullable<Pause>, trigger: RoomPart, alert: RoomPart) => {
  const id = h.id('room-paused')

  return h.div
    .key('paused')
    .class('room-paused')
    .attrs({ role: 'group', 'aria-labelledby': id })
    .onMount(ReturnFocus({ container: '.room', target: '.room-scroll' }))
    .children(
      h.div
        .class('room-line')
        .children(
          h.strong.id(id).children('Room paused'),
          h.div.children(pauseMessage(pause)),
          alert,
        ),
      trigger,
    )
}

const settingError = (
  change: RoomView['state']['rooms']['changes'][string] | undefined,
  room: RoomId | undefined,
  budgeted: boolean,
) => {
  if (!change) {
    return undefined
  }

  const { action, error } = change
  const setting = action._tag === 'SetLimit' || (budgeted && action._tag === 'SetBudget')

  return setting && action.room === room ? error : undefined
}

const pauseState = ({ queries, state, key }: RoomView) => {
  const watched = AsyncResult.isSuccess(queries.room) ? queries.room.value : undefined
  const page = watched?._tag === 'Opened' ? watched : undefined
  const pause = roomPause(page, state.sidebarNow)

  const change = state.rooms.changes[key]
  const error = settingError(change, page?.room, !!pause)

  return { page, pause, error, continuing: error === null && change?.action._tag === 'SetBudget' }
}

const openedMenu = ({ rooms: { menu } }: RoomView['state'], room: RoomId) =>
  menu?.room === room ? menu.name : undefined

export const roomPauseControls = (h: H, view: RoomView, name: string | undefined) => {
  const { queries, state, key, workspace, reconnecting } = view
  const { page, pause, error, continuing } = pauseState(view)
  const pending = error === null
  const phrase = headerPhrase(pause, pending, state.sidebarNow)

  if (!name || workspace.preview || !page) {
    return { phrase }
  }

  const disabled = !changeableRoom(state, queries, key)
  const { room } = page
  const choices = pauseChoices(key, room, pause, disabled)
  const opened = openedMenu(state, room)

  const common = {
    disabled: reconnecting,
    menuClass: 'thread-row-menu room-menu',
    ...(reconnecting && { title: 'Waiting for the connection' }),
  }

  const menu = choiceMenu(h, {
    ...common,
    key: 'room-options',
    open: opened === 'Room' || opened === 'RoomLimit',
    label: `Room options for ${name}`,
    look: buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }),
    content: icon(h, 'more'),
    choices: choiceSections([
      choices,
      limitChoices(view, room, disabled),
      [
        {
          value: 'TurnOff',
          label: 'Turn off room…',
          danger: true,
          disabled,
          message: AppMessage.RequestedRoomOff({ key, room }),
        },
      ],
    ]),
    changed: (open) => AppMessage.ChangedRoomMenu({ menu: open ? { name: 'Room', room } : null }),
  })

  const alert =
    error && h.div.class('room-line').attr('role', 'alert').children(roomBudgetFailureText(error))

  if (!pause?.paused) {
    return { phrase, menu, alert }
  }

  const label = continuing ? 'Continuing…' : 'Continue'

  const trigger = choiceMenu(h, {
    ...common,
    key: 'room-continue',
    open: opened === 'Paused',
    label,
    side: 'top',
    look: buttonClass({ variant: 'secondary', size: 'xs' }),
    wrapperClass: 'room-continue',
    content: label,
    choices,
    changed: (open) => AppMessage.ChangedRoomMenu({ menu: open ? { name: 'Paused', room } : null }),
  })

  return { phrase, menu, note: pausedNote(h, pause, trigger, alert) }
}
