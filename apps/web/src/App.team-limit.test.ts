import { test } from 'bun:test'

import { RunId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type { TeamLimit } from '@harness/contracts/team-limit'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'

import { ReturnFocus } from '#components/ReturnFocus'

import { issued } from './app-scene.test-utils.ts'
import { button, menuItem } from './button-locator.fixture.ts'
import {
  apiMember,
  emptyRoom,
  releaseRoom,
  roomId,
  roomWorkspace,
  threadSceneWithRoom,
} from './room-posts.fixture.ts'
import { releaseBoard } from './workspace/board-page.fixture.ts'
import { ChangeRoom } from './workspace/room-commands.ts'

const open = MenuEvents.RequestedOpen({ triggerId: null, reason: 'trigger-press' })

const team = (limit?: TeamLimit, threads: Workspace['threads'] = roomWorkspace.threads) =>
  threadSceneWithRoom()
    .loaded('room', emptyRoom)
    .loaded('workspace', {
      ...roomWorkspace,
      threads,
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
    .expect(menuItem('Pause at plan limit'))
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
    .expect(menuItem('Pause at 80% of plan limit'))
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
    .expect(menuItem('Pause at plan limit'))
    .toBeAbsent()
})

test('the user can stop a team whose agents are all paused at the limit', () => {
  const stop = button('Stop team')

  const pause = {
    thread: releaseBoard.member,
    runId: RunId.make('paused'),
    stopSequence: 4,
    percent: 80,
    account: 'work',
    window: 300,
    resetsAt: 9000,
  }

  const alert = {
    kind: 'Failed',
    sequence: 4,
    reason: 'UsageLimitReached',
    paused: true,
    teamLimit: { percent: 80, account: 'work', window: 300, resetsAt: 9000 },
  } as const

  const idle = [{ ...apiMember, status: 'Failed' as const, alert }]

  team({ percent: 80, members: [], paused: [pause] }, idle)
    .expect(stop)
    .toExist()
})
