import { expect, test } from 'bun:test'

import { RoomError, RoomId } from '@harness/contracts/room'
import type { RoomBudget } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, TestHost } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { AppMessage } from './app-state.ts'
import { asking, mountRoom, roomProps, runRoom } from './App.room-questions.fixture.ts'
import { button } from './button-locator.fixture.ts'
import { openPage, roomId, threadSceneWithRoom } from './room-posts.fixture.ts'
import { ChangeRoom } from './workspace/room-commands.ts'

const interactive: RoomBudget = { preset: 'interactive', used: 12, limit: 32 }
const exhausted = { ...interactive, used: 32 }

const watched = (budget: RoomBudget, room = roomId) => ({
  ...openPage({ room, posts: [], total: 0, hasOlder: false }),
  settings: { collaboration: true, budget },
})

const scene = (budget: RoomBudget) => threadSceneWithRoom().loaded('room', watched(budget))

const paused = () => scene(exhausted).mounted(ReturnFocus)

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
    .loaded('room', watched(exhausted, RoomId.make('replacement')))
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

      play.root.send(AppMessage.ChangedRoomMenu({ menu: 'Paused' }))

      yield* play.expect(HtmlLocator.role('menuitem', { name: '32 runs without you' })).toExist()

      play.root.setProps({ ...props, watched: watched(interactive) })

      yield* TestHost.settle

      expect(play.root.model()?.rooms.menu).toBeNull()

      yield* play.expect(resume).toBeAbsent()
    }),
  ))
