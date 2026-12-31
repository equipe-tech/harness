import { expect, test } from 'bun:test'

import { RoomError, RoomId } from '@harness/contracts/room'
import type { RoomBudget } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, TestHost } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { issued } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { asking, mountRoom, roomProps, runRoom } from './App.room-questions.fixture.ts'
import { button } from './button-locator.fixture.ts'
import {
  openPage,
  releaseRoom,
  roomId,
  roomStory,
  threadSceneWithRoom,
} from './room-posts.fixture.ts'
import { ChangeRoom } from './workspace/room-commands.ts'

const interactive: RoomBudget = { preset: 'interactive', used: 12, limit: 32 }
const exhausted = { ...interactive, used: 32 }
const key = '["/work","release"]'
const replacement = RoomId.make('replacement')

const watched = (budget: RoomBudget, room = roomId) => ({
  ...openPage({ room, posts: [], total: 0, hasOlder: false }),
  settings: { collaboration: true, budget },
})

const scene = (budget: RoomBudget) => threadSceneWithRoom().loaded('room', watched(budget))

const paused = () => scene(exhausted).mounted(ReturnFocus)

const reset = (target: typeof releaseRoom, room: RoomId, hours: 1 | 4) =>
  issued(
    ChangeRoom.make({
      ...target,
      action: { _tag: 'SetBudget', room, budget: { preset: 'autonomous', hours } },
    }),
  )

const open = MenuEvents.RequestedOpen({ triggerId: null, reason: 'trigger-press' })
const note = HtmlLocator.role('group', { name: 'Room paused' })
const alert = HtmlLocator.role('alert')
const resume = button('Continue')
const options = button('Room options for Release')
const turnOff = HtmlLocator.role('menuitem', { name: 'Turn off room…' })

test('the room menu restarts even the current choice, ignores a second pick until settlement and then accepts seven days', () => {
  const panel = scene(interactive)
    .childEmit(Menu, 'room-options', open)
    .expect(HtmlLocator.role('group', { name: 'Pause after · now 12 of 32 runs' }))
    .toExist()
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: 'interactive' }))
    .keepPending(ChangeRoom)
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: '4' }))

  expect(panel.pending.map(({ command }) => command.args)).toEqual([
    {
      project: '/work',
      group: 'release',
      action: { _tag: 'SetBudget', room: 'original', budget: { preset: 'interactive' } },
    },
  ])

  panel
    .resolve(ChangeRoom, Component.noop)
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: '168' }))

  expect(panel.pending.at(-1)?.command.args).toEqual({
    project: '/work',
    group: 'release',
    action: { _tag: 'SetBudget', room: 'original', budget: { preset: 'autonomous', hours: 168 } },
  })
})

test('Continue stays enabled and the pause stays visible through the receipt until the watched count resets', () => {
  paused()
    .childEmit(Menu, 'room-continue', open)
    .expect(turnOff)
    .toBeAbsent()
    .childEmit(Menu, 'room-continue', MenuEvents.Picked({ value: '4' }))
    .expect(button('Continuing…'))
    .toBeDisabled(false)
    .expect(Locator.text('Saving…'))
    .toExist()
    .childEmit(Menu, 'room-options', open)
    .expect(HtmlLocator.role('menuitem', { name: '4 hours or 512 runs' }))
    .toHaveAttribute('aria-disabled', 'true')
    .expect(turnOff)
    .toHaveAttribute('aria-disabled', 'true')
    .resolve(ChangeRoom, Component.noop)
    .expect(note)
    .toExist()
    .loaded('room', watched(interactive))
    .expect(note)
    .toBeAbsent()
})

test('a failure belongs to the paused room and either menu clears it on open', () => {
  paused()
    .childEmit(Menu, 'room-continue', MenuEvents.Picked({ value: '1' }))
    .fail(ChangeRoom, new RoomError({ reason: 'Changed' }))
    .expect(Locator.inside(note, alert))
    .toHaveText('This room was replaced. Choose again.')
    .childEmit(Menu, 'room-options', open)
    .expect(alert)
    .toBeAbsent()
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: '1' }))
    .fail(ChangeRoom, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(Locator.inside(note, alert))
    .toHaveText('Could not change the room. Try again.')
    .childEmit(Menu, 'room-continue', open)
    .expect(alert)
    .toBeAbsent()
})

test('a running room clears a failure on retry and never shows a stale failure after replacement', () => {
  scene(interactive)
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: '4' }))
    .fail(ChangeRoom, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(alert)
    .toHaveText('Could not change the room. Try again.')
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: '1' }))
    .expect(alert)
    .toBeAbsent()
    .loaded('room', watched(exhausted, replacement))
    .mounted(ReturnFocus)
    .fail(ChangeRoom, new RoomError({ reason: 'Changed' }))
    .expect(alert)
    .toBeAbsent()
    .expect(resume)
    .toBeDisabled(false)
})

test('reconnecting preserves the note but blocks both triggers and stale picks', () => {
  paused()
    .loaded('room', { ...watched(exhausted), reconnecting: true })
    .expect(resume)
    .toBeDisabled()
    .expect(options)
    .toBeDisabled()
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: '24' }))
    .expectNone()
})

test('the Continue menu closes when a post elsewhere resets the count', () =>
  runRoom(
    Effect.gen(function* () {
      const member = asking('API', 1)
      const props = roomProps(member, [member])
      const { play } = yield* mountRoom({ ...props, watched: watched(exhausted) })

      yield* play.click(resume)

      yield* play.expect(HtmlLocator.role('menuitem', { name: '32 runs without you' })).toExist()

      play.root.setProps({ ...props, watched: watched(interactive) })

      yield* TestHost.settle

      expect(play.root.model()?.rooms.menu).toBeNull()

      yield* play.expect(resume).toBeAbsent()
    }),
  ))

test.each([
  { name: 'Room options for Checkout', item: 'Turn off room…' },
  { name: 'Continue', item: '32 runs without you' },
])('the $name menu closes when another room replaces the one it was opened for', ({ name, item }) =>
  runRoom(
    Effect.gen(function* () {
      const member = asking('API', 1)
      const props = roomProps(member, [member])
      const { play } = yield* mountRoom({ ...props, watched: watched(exhausted) })
      const choice = HtmlLocator.role('menuitem', { name: item })

      yield* play.click(button(name))

      yield* play.expect(choice).toExist()

      play.root.setProps({ ...props, watched: watched(exhausted, replacement) })

      yield* TestHost.settle

      expect(play.root.model()?.rooms.menu).toBeNull()

      yield* play.expect(choice).toBeAbsent()

      yield* play.click(button(name))

      yield* play.expect(choice).toExist()
    }),
  ),
)

test('a pick made for a replaced room changes nothing in its replacement', () => {
  const story = roomStory()
    .loaded('room', watched(interactive, replacement))
    .send(AppMessage.PickedRoomBudget({ key, room: roomId, hours: 4 }))
    .expectNone()
    .send(AppMessage.RequestedRoomOff({ key, room: roomId }))
    .expectNone()

  expect(story.model.rooms.turningOff).toBeNull()

  story.send(AppMessage.PickedRoomBudget({ key, room: replacement, hours: 4 }))

  expect(story.pending.at(-1)?.command.args).toMatchObject({ action: { room: replacement } })
})

test('the reply for a replaced room never settles the change of its replacement', () => {
  const first = reset(releaseRoom, roomId, 4)
  const second = reset(releaseRoom, replacement, 4)
  const pick = AppMessage.PickedRoomBudget({ key, room: replacement, hours: 4 })

  roomStory()
    .loaded('room', watched(interactive))
    .send(AppMessage.PickedRoomBudget({ key, room: roomId, hours: 4 }))
    .keepPending(ChangeRoom)
    .loaded('room', watched(interactive, replacement))
    .send(pick)
    .expectExact(first, second)
    .fail(first, new RoomError({ reason: 'Changed' }))
    .send(pick)
    .expectExact(second)
})

const turnOn = issued(ChangeRoom.make({ ...releaseRoom, action: { _tag: 'TurnOn' } }))

const turnedOnBeforeReply = () =>
  roomStory()
    .loaded('room', { _tag: 'Off' })
    .send(AppMessage.RequestedRoomOn({ key }))
    .keepPending(ChangeRoom)
    .loaded('room', watched(interactive))

test('an open room accepts a budget before the reply that turned it on, and that reply settles nothing', () => {
  const pick = AppMessage.PickedRoomBudget({ key, room: roomId, hours: 4 })
  const budget = reset(releaseRoom, roomId, 4)
  const story = turnedOnBeforeReply().send(pick).expectExact(turnOn, budget)

  story.fail(turnOn, new WorkspaceError({ reason: 'Unavailable' }))

  expect(story.model.rooms.changes[key]).toMatchObject({
    action: { _tag: 'SetBudget' },
    error: null,
  })

  story.send(pick).expectExact(budget)
})

test('an open room can be turned off before the reply that turned it on', () => {
  const request = AppMessage.RequestedRoomOff({ key, room: roomId })

  const turnOff = issued(
    ChangeRoom.make({ ...releaseRoom, action: { _tag: 'TurnOff', room: roomId, sequence: 0 } }),
  )

  turnedOnBeforeReply()
    .send(request)
    .send(AppMessage.ConfirmedRoomOff({ key, room: roomId, sequence: 0 }))
    .expectExact(turnOn, turnOff)
})

test('the late reply of the same action settles only the request that sent it', () => {
  const story = turnedOnBeforeReply()
    .send(AppMessage.RequestedRoomOff({ key, room: roomId }))
    .send(AppMessage.CaughtUpRoom({ key, room: null, total: null }))
    .resolve(HtmlCommand.Focus, { found: true })
    .keepPending(ChangeRoom)
    .loaded('room', { _tag: 'Off' })
    .send(AppMessage.RequestedRoomOn({ key }))
    .expectExact(turnOn, turnOn)
    .fail(ChangeRoom, new WorkspaceError({ reason: 'Unavailable' }))
    .send(AppMessage.SettledRoomChange({ key, request: 1, error: null }))
    .send(AppMessage.RequestedRoomOn({ key }))
    .expectExact(turnOn)

  expect(story.model.rooms.changes[key]).toEqual({
    request: 2,
    action: { _tag: 'TurnOn' },
    error: null,
  })
})

test('a pending turn off keeps its dialog open until another room replaces the one it names', () => {
  const story = roomStory()
    .loaded('room', watched(interactive))
    .send(AppMessage.RequestedRoomOff({ key, room: roomId }))
    .send(AppMessage.ConfirmedRoomOff({ key, room: roomId, sequence: 0 }))
    .keepPending(ChangeRoom)
    .send(AppMessage.ClosedRoomOff())

  expect(story.model.rooms.turningOff).toBe(key)

  story.loaded('room', watched(interactive, replacement)).send(AppMessage.ClosedRoomOff())

  expect(story.model.rooms.turningOff).toBeNull()
})

test('a pending turn off disables the choices of its room but not those of a replacement', () => {
  const choice = HtmlLocator.role('menuitem', { name: '4 hours or 512 runs' })

  scene(interactive)
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: 'TurnOff' }))
    .click(button('Turn off room'))
    .keepPending(ChangeRoom)
    .childEmit(Menu, 'room-options', open)
    .expect(choice)
    .toHaveAttribute('aria-disabled', 'true')
    .expect(turnOff)
    .toHaveAttribute('aria-disabled', 'true')
    .expect(button('Cancel'))
    .toBeDisabled()
    .loaded('room', watched(interactive, replacement))
    .childEmit(Menu, 'room-options', open)
    .expect(choice)
    .toHaveAttribute('aria-disabled', false)
    .expect(turnOff)
    .toHaveAttribute('aria-disabled', false)
    .expect(button('Cancel'))
    .toBeDisabled(false)
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: '4' }))
    .expectExact(
      issued(
        ChangeRoom.make({
          ...releaseRoom,
          action: { _tag: 'TurnOff', room: roomId, sequence: 0 },
        }),
      ),
      reset(releaseRoom, replacement, 4),
    )
})

test('a room seen on retires a failed turn on, so turning it off later shows no old failure', () =>
  runRoom(
    Effect.gen(function* () {
      const member = asking('API', 1)
      const props = roomProps(member, [member])
      const target = '["/project","group"]'
      const failed = { request: 1, action: { _tag: 'TurnOn' }, error: 'Unavailable' } as const

      const { play } = yield* mountRoom({
        ...props,
        initial: {
          ...props.initial,
          rooms: { ...props.initial.rooms, changes: { [target]: failed } },
        },
        watched: { _tag: 'Off' },
      })

      yield* play.expect(alert).toExist()

      play.root.setProps({ ...props, watched: { ...watched(interactive), reconnecting: true } })

      yield* TestHost.settle

      expect(play.root.model()?.rooms.changes[target]).toEqual(failed)

      play.root.setProps({ ...props, watched: watched(interactive) })

      yield* TestHost.settle

      play.root.setProps({ ...props, watched: { _tag: 'Off' } })

      yield* play.expect(button('Turn on room')).toExist()

      yield* play.expect(alert).toBeAbsent()
    }),
  ))

test('a change in another room neither forgets nor settles the one still in flight', () => {
  const other = { project: '/work', group: 'test' }
  const otherKey = '["/work","test"]'
  const otherRoom = RoomId.make('other')

  const first = reset(releaseRoom, roomId, 4)
  const second = reset(other, otherRoom, 4)
  const third = reset(releaseRoom, roomId, 1)
  const pick = (hours: 1 | 4) => AppMessage.PickedRoomBudget({ key, room: roomId, hours })

  const show = (target: typeof other, room: RoomId) => {
    story
      .send(AppMessage.OpenedRoom({ ...target, from: 'Group' }))
      .resolve(HtmlCommand.Focus, { found: true })
      .keepPending(ChangeRoom)
      .loaded('room', watched(interactive, room))
  }

  const story = roomStory()
    .loaded('room', watched(interactive))
    .send(pick(4))
    .keepPending(ChangeRoom)

  show(other, otherRoom)

  story
    .send(AppMessage.CaughtUpRoom({ key, room: null, total: null }))
    .send(AppMessage.PickedRoomBudget({ key: otherKey, room: otherRoom, hours: 4 }))

  show(releaseRoom, roomId)

  story.send(pick(1)).expectExact(first, second)

  story.resolve(first, Component.noop).send(pick(1)).expectExact(second, third)

  story.keepPending(ChangeRoom)

  show(other, otherRoom)

  story
    .send(AppMessage.PickedRoomBudget({ key: otherKey, room: otherRoom, hours: 1 }))
    .expectExact(second, third)
})
