import { test } from 'bun:test'

import type { BoardChannel } from '@harness/contracts/board-view'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'

import { blankEditor, threadDetail, threadScene, threadSummary } from './app-scene.test-utils.ts'
import type { AppModel } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { releaseBoard } from './workspace/board-page.fixture.ts'
import { openedChannel } from './workspace/worker-panel.ts'

const project = '/work'
const release = { id: 'release', name: 'Release' }
const target = { project, group: release.id }
const notes = threadSummary({ id: ThreadId.make('notes'), title: 'Notes', project })

const member = (id: string, changes: Partial<ThreadSummary> = {}) =>
  threadSummary({
    id: ThreadId.make(id),
    title: id.toUpperCase(),
    project,
    group: release,
    ...changes,
  })

const api = member('api')
const web = member('web')
const completed = { state: 'Completed', at: 1, revision: 'a' } as const
const snoozed = { state: 'Snoozed', at: 1, revision: 'a' } as const
const stopped = { reason: 'Stopped', thread: api.id } as const
const unreviewed = { reason: 'Reviewer' } as const

const team = (
  members: ReadonlyArray<ThreadSummary>,
  attention: BoardChannel['attention'] = [],
): Workspace => ({
  preview: false,
  threads: [notes, ...members],
  rooms: [{ ...target, board: { ...releaseBoard, attention } }],
})

const open = (workspace: Workspace) => threadScene(workspace)(threadDetail(notes))

const started = (workspace: Workspace, change: (model: AppModel) => AppModel) =>
  HtmlScene.start(AppNoDeps, { selected: notes.id }).given(change, {
    workspace,
    thread: threadDetail(notes),
  })

const onBoard = (inboxOpen: boolean) =>
  started(team([api]), (model) => ({
    ...model,
    inboxOpen,
    workerPanel: openedChannel(model.workerPanel, target, 'Board'),
  }))

const channel = button('Room for Release')
const row = (title: string) => button(title)

test('only a group with a Board replaces its room button with a channel', () => {
  const ordinary = { ...team([api]), rooms: [target] }

  open(ordinary)
    .expect(button('Open room for Release'))
    .toExist()
    .expect(channel)
    .toBeAbsent()
    .loaded('workspace', team([api]))
    .expect(channel)
    .toHaveAttribute('aria-pressed', 'false')
    .expect(button('Open room for Release'))
    .toBeAbsent()
})

test('the channel opens the panel over the same thread', () => {
  open(team([api]))
    .expectMount(blankEditor)
    .click(channel)
    .resolve(HtmlCommand.Focus, { found: true })
    .expect(channel)
    .toHaveAttribute('aria-pressed', 'true')
    .expect(row('Notes'))
    .toHaveAttribute('aria-current', 'true')
    .expect(HtmlLocator.role('complementary', { name: 'Room' }))
    .toExist()
})

test('the channel is pressed on the Board tab and released while the Inbox covers the panel', () => {
  onBoard(false).expect(channel).toHaveAttribute('aria-pressed', 'true')

  onBoard(true).expect(channel).toHaveAttribute('aria-pressed', 'false')
})

test.each([
  ['pinned', { pinnedAt: 1 }],
  ['completed', { lifecycle: completed }],
  ['snoozed', { lifecycle: snoozed }],
])('the channel stays while every member is %s', (_, change) => {
  open(team([{ ...api, ...change }]))
    .expectMount(blankEditor)
    .expect(channel)
    .toExist()
    .click(button(/^Release/u))
    .expect(channel)
    .toBeAbsent()
})

test('the channel leaves with its last member', () => {
  open(team([{ ...api, lifecycle: completed }]))
    .expect(channel)
    .toExist()
    .loaded('workspace', team([{ ...api, archivedAt: 1 }]))
    .expect(channel)
    .toBeAbsent()
})

test('a stopped task marks its owner, and a missing reviewer marks the channel', () => {
  open(team([api, web], [stopped]))
    .expectMount(blankEditor)
    .expect(row('API'))
    .toHaveAttribute('aria-description', /Idle, Has a stopped task/u)
    .expect(row('WEB'))
    .toHaveAttribute('aria-description', 'harness, Idle')
    .expect(channel)
    .toHaveText('Room')
    .loaded('workspace', team([api, web], [unreviewed, stopped]))
    .expect(channel)
    .toHaveAttribute('aria-description', 'Needs a reviewer')
    .loaded('workspace', team([api, web], [stopped]))
    .click(button('Open API in Release (Has a stopped task). Needs attention: 1. Running: 0.'))
    .expect(row('API'))
    .toHaveAttribute('aria-current', 'true')
})

test('a reason marks the channel once its thread left the group', () => {
  open(team([web], [{ reason: 'Stopped' }]))
    .expectMount(blankEditor)
    .expect(channel)
    .toHaveAttribute('aria-description', 'Has a stopped task')
    .click(button('Open room for Release (Has a stopped task). Needs attention: 1. Running: 0.'))
    .resolve(HtmlCommand.Focus, { found: true })
    .expect(channel)
    .toHaveAttribute('aria-pressed', 'true')
})

test('a reason follows its thread between a closed shelf and the list', () => {
  open(team([{ ...api, lifecycle: completed }, web], [stopped]))
    .expectMount(blankEditor)
    .expect(channel)
    .toHaveAttribute('aria-description', 'Has a stopped task')
    .expect(button(/^Open API in Release \(Has a stopped task\)/u))
    .toExist()
    .click(button(/^Completed/u))
    .expect(channel)
    .toHaveText('Room')
    .expect(row('API'))
    .toHaveAttribute('aria-description', /Has a stopped task/u)
})

test('the heading puts a reason after a member that needs the user and before a finished one', () => {
  const needs = [stopped]

  open(team([{ ...api, status: 'Done' }, member('run', { status: 'Running' })], needs))
    .expect(button('Open API in Release (Has a stopped task). Needs attention: 1. Running: 1.'))
    .toExist()
    .loaded('workspace', team([api, member('end', { status: 'Done' })], needs))
    .expect(button('Open API in Release (Has a stopped task). Needs attention: 2. Running: 0.'))
    .toExist()
    .loaded('workspace', team([api, member('ask', { status: 'Waiting' })], needs))
    .expect(button('Open ASK in Release (Waiting for you). Needs attention: 2. Running: 0.'))
    .toExist()
    .loaded('workspace', team([api, member('bad', { status: 'Failed' })], needs))
    .expect(button('Open BAD in Release (Failed). Needs attention: 2. Running: 0.'))
    .toExist()
    .loaded('workspace', team([api, member('end', { status: 'Done' })]))
    .expect(button('Open END in Release (Unread). Needs attention: 1. Running: 0.'))
    .toExist()
})

test('an owner that waits for the user keeps its own state', () => {
  open(team([{ ...api, status: 'Waiting' }], [stopped]))
    .expect(row('API'))
    .toHaveText('APIWaiting for you')
})

test('a stopped task marks its owner in the status list, where the group has no channel', () => {
  started(team([api], [stopped]), (model) => ({ ...model, view: 'Activity' }))
    .expect(row('API'))
    .toHaveAttribute('aria-description', /Has a stopped task/u)
    .expect(channel)
    .toBeAbsent()
    .expect(button('Inbox'))
    .toHaveText('Inbox')
})

test('the status list marks a channel whose thread left without blaming a member', () => {
  open(team([web], [{ reason: 'Stopped' }, { reason: 'Reviewer' }]))
    .expectMount(blankEditor)
    .childEmit(Menu, 'sidebar-view-menu', MenuEvents.Picked({ value: 'Activity' }))
    .expect(HtmlLocator.role('heading', { name: 'Waiting for you' }))
    .toHaveText('Waiting for you')
    .expect(channel)
    .toHaveText('ReleaseHNeeds a reviewer')
    .expect(channel)
    .toHaveAttribute('aria-description', 'harness, Needs a reviewer')
    .expect(row('WEB'))
    .toHaveAttribute('aria-description', 'harness, Idle')
    .expect(HtmlLocator.role('heading', { name: /^Idle/u }))
    .toHaveText('Idle2')
    .click(channel)
    .resolve(HtmlCommand.Focus, { found: true })
    .expect(channel)
    .toHaveAttribute('aria-pressed', 'true')
    .expect(row('Notes'))
    .toHaveAttribute('aria-current', 'true')
})

test('the waiting count of the status list leaves the channel out', () => {
  const asking = member('ask', { status: 'Waiting' })

  started(team([asking], [{ reason: 'Stopped' }]), (model) => ({ ...model, view: 'Activity' }))
    .expect(HtmlLocator.role('heading', { name: /^Waiting for you/u }))
    .toHaveText('Waiting for you1')
    .expect(channel)
    .toExist()
})
