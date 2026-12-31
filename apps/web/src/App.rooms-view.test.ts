import { expect, test } from 'bun:test'

import { RoomPostId } from '@harness/contracts/room'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, Scene, Story } from 'effect/ui/testing'

import { commandEntries } from './app-palette-commands.ts'
import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { apiMember, releaseRoom, roomId } from './room-posts.fixture.ts'
import { CopyButton, HideCopyNotice } from './workspace/components/CopyButton.ts'
import { CopyText } from './workspace/thread-organization.ts'
import { openedRoom } from './workspace/worker-panel.ts'

const menu = 'group-options-["/work","release"]'
const open = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })
const roomButton = button('Open room for Release')
const entry = HtmlLocator.role('menuitem', { name: /room/iu })
const thread = threadDetail(apiMember)

const palette = (workspace: Workspace) => {
  const scene = Story.start(AppNoDeps, { selected: thread.id }).given((model) => model, {
    workspace,
    thread,
  })

  return commandEntries({
    model: scene.model,
    queries: scene.queries,
    props: { selected: thread.id },
  })
    .filter(({ message }) => message._tag === 'OpenedRoom')
    .map(({ title }) => title)
}

test('room controls follow workspace support and the room of the selected member', () => {
  const old: Workspace = { preview: false, threads: [apiMember] }

  const scene = threadScene(old)(thread)
    .expectMount(blankEditor)
    .childEmit(Menu, menu, open)
    .expect(entry)
    .toBeAbsent()
    .expect(roomButton)
    .toBeAbsent()
    .expect(button('Open room'))
    .toBeAbsent()

  expect(palette(old)).toEqual([])

  scene
    .loaded('workspace', { ...old, rooms: [] })
    .expect(entry)
    .toExist()
    .expect(roomButton)
    .toBeAbsent()
    .expect(button('Open room'))
    .toBeAbsent()

  expect(palette({ ...old, rooms: [] })).toEqual(['Turn on room…'])

  scene
    .loaded('workspace', { ...old, rooms: [releaseRoom] })
    .expect(roomButton)
    .toExist()
    .expect(button('Open room'))
    .toExist()

  expect(palette({ ...old, rooms: [releaseRoom] })).toEqual(['Open room'])

  scene
    .click(button('Open the environment panel'))
    .expect(button('Room'))
    .toExist()
    .loaded('workspace', old)
    .expect(button('Room'))
    .toBeAbsent()
})

test('archiving the last member gives the reader a way back to the log', () => {
  HtmlScene.start(AppNoDeps, { selected: apiMember.id })
    .given((model) => ({ ...model, workerPanel: openedRoom(model.workerPanel, releaseRoom) }), {
      workspace: { preview: false, threads: [{ ...apiMember, archivedAt: 1 }], rooms: [] },
    })
    .expect(Locator.className('room-message'))
    .toHaveText('Unarchive a thread in this group to open the room.')
})

test('a lost group offers the outgoing post before the next text in a single copy', () => {
  const message = { text: 'Sent first', mentions: [] }
  const key = '["/work","release"]'

  const scene = HtmlScene.start(AppNoDeps, {
    selected: apiMember.id,
    initialRoomDrafts: [
      {
        key,
        message: { text: 'Next draft', mentions: [] },
        outgoing: {
          message,
          request: { ...releaseRoom, room: roomId, ...message, post: RoomPostId.make('out') },
          since: 5,
        },
      },
    ],
  }).given((model) => ({ ...model, workerPanel: openedRoom(model.workerPanel, releaseRoom) }), {
    workspace: { preview: false, threads: [], rooms: [] },
  })

  const props = Schema.decodeUnknownSync(CopyButton.props)(
    Scene.children(scene.view, CopyButton)[0]?.props,
  )

  HtmlScene.start(CopyButton, props)
    .expect(button('Copy your draft'))
    .toHaveText('Copy your draft')
    .click(button('Copy your draft'))
    .resolve(issued(CopyText.make({ text: 'Sent first\nNext draft' })), Component.noop)
    .expect(HtmlLocator.role('button'))
    .toHaveText('Copied')
    .keepPending(HideCopyNotice)
    .click(button('Copied'))
    .fail(CopyText, 'Denied')
    .expect(HtmlLocator.role('button'))
    .toHaveText('Copy failed')
})
