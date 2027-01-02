import { test } from 'bun:test'

import { RoomError } from '@harness/contracts/room'
import type { TeamLimit } from '@harness/contracts/team-limit'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'

import { ReturnFocus } from '#components/ReturnFocus'

import { issued } from './app-scene.test-utils.ts'
import {
  emptyRoom,
  releaseRoom,
  roomId,
  roomWorkspace,
  threadSceneWithRoom,
} from './room-posts.fixture.ts'
import { releaseBoard } from './workspace/board-page.fixture.ts'
import { ChangeRoom } from './workspace/room-commands.ts'

const open = MenuEvents.RequestedOpen({ triggerId: null, reason: 'trigger-press' })
const item = (name: string) => HtmlLocator.role('menuitem', { name })

const team = (limit?: TeamLimit) =>
  threadSceneWithRoom()
    .loaded('room', emptyRoom)
    .loaded('workspace', {
      ...roomWorkspace,
      rooms: [
        { ...releaseRoom, board: { ...releaseBoard, room: roomId, ...(limit && { limit }) } },
      ],
    })
    .mounted(ReturnFocus)

const saved = (percent: number | null) =>
  issued(ChangeRoom.make({ ...releaseRoom, action: { _tag: 'SetLimit', room: roomId, percent } }))

test('the user sets the limit of a team in its room options and sees a refusal', () => {
  team()
    .childEmit(Menu, 'room-options', open)
    .expect(item('Pause at plan limit'))
    .toExist()
    .childEmit(Menu, 'room-options-PlanLimit', open)
    .expect(HtmlLocator.role('group', { name: 'Use of your whole account' }))
    .toExist()
    .childEmit(Menu, 'room-options-PlanLimit', MenuEvents.Picked({ value: 'limit-80' }))
    .expectExact(saved(80))
    .fail(ChangeRoom, new RoomError({ reason: 'Changed' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('This room was replaced. Choose again.')
})

test('the options name the current limit and turn it off', () => {
  team({ percent: 80, members: [], paused: [] })
    .childEmit(Menu, 'room-options', open)
    .expect(item('Pause at 80% of plan limit'))
    .toExist()
    .childEmit(Menu, 'room-options-PlanLimit', open)
    .childEmit(Menu, 'room-options-PlanLimit', MenuEvents.Picked({ value: 'limit-off' }))
    .expectExact(saved(null))
    .resolve(ChangeRoom, Component.noop)
})

test('a group without a team has no plan limit to set', () => {
  threadSceneWithRoom()
    .loaded('room', emptyRoom)
    .childEmit(Menu, 'room-options', open)
    .expect(item('Pause at plan limit'))
    .toBeAbsent()
})
