import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { liveSidebar } from './app-queries.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { projectGroups, sidebarLists } from './workspace/sidebar-order.ts'
import { PinThread } from './workspace/thread-organization.ts'
import { PlaceThreads } from './workspace/thread-placement.ts'

const project = '/service'
const api = { id: 'api', name: 'API' }

const thread = (
  id: string,
  position: number,
  more: Partial<ThreadSummary> = {},
): ThreadSummary => ({
  id: ThreadId.make(id),
  project,
  projectName: 'Service',
  provider: 'Codex',
  title: id,
  lastActivityAt: null,
  status: 'Idle',
  position,
  ...more,
})

const a = thread('a', 40)
const b = thread('b', 30)
const c = thread('c', 20)
const listed = (...threads: ReadonlyArray<ThreadSummary>) => ({ preview: false, threads })

const story = (...threads: ReadonlyArray<ThreadSummary>) =>
  Story.start(AppNoDeps, { selected: a.id })
    .loaded('workspace', listed(...threads))
    .loaded('thread', threadDetail(a))

const order = ({ model, queries }: ReturnType<typeof story>) => {
  if (queries.workspace._tag !== 'Success') {
    throw new Error('Workspace is not loaded')
  }

  const shown = liveSidebar(queries.workspace.value, queries.thread, a.id, model.threadChanges)

  return projectGroups(sidebarLists(shown, model.archives).live, false, [])
    .flatMap(({ threads }) => threads)
    .map(({ id }) => String(id))
}

const drop = (
  moved: ThreadSummary,
  anchor: ThreadSummary,
  side: 'Above' | 'Below',
  group: string | null = null,
) =>
  AppMessage.DroppedThreads({
    project,
    group,
    place: { anchor: anchor.id, side },
    expectedMemberships: [{ thread: moved.id, group: moved.group?.id ?? null }],
  })

const unavailable = new WorkspaceError({ reason: 'Unavailable' })

test('moves a dropped thread at once and keeps its place until the list has the saved position', () => {
  const view = story(a, b, c).send(drop(c, a, 'Above'))

  expect(order(view)).toEqual(['c', 'a', 'b'])

  view.resolve(PlaceThreads, [{ thread: c.id, position: 50 }])

  expect(order(view)).toEqual(['c', 'a', 'b'])

  view.loaded('workspace', listed(a, { ...b, title: 'Renamed' }, c))

  expect(order(view)).toEqual(['c', 'a', 'b'])

  view
    .loaded('workspace', listed({ ...c, position: 50 }, a, b))
    .subscription('reflected-thread-change-1', AppMessage.ReflectedThreadChange({ sequence: 1 }))

  expect(view.model.threadChanges).toEqual([])
  expect(order(view)).toEqual(['c', 'a', 'b'])
})

test('returns a refused move and reports it on the moved thread', () => {
  const view = story(a, b, c)
    .send(drop(c, a, 'Above'))
    .fail(PlaceThreads, unavailable)

  expect(order(view)).toEqual(['a', 'b', 'c'])

  expect(view.model.threadActionFailure).toEqual({
    id: c.id,
    action: 'Place',
    reason: 'Unavailable',
  })
})

test('keeps the last of two moves when the first reply arrives late', () => {
  const view = story(a, b, c)
    .send(drop(c, a, 'Above'))
    .keepPending(PlaceThreads)
    .send(drop(c, a, 'Below'))

  expect(order(view)).toEqual(['a', 'c', 'b'])

  view.loaded('workspace', listed({ ...c, position: 50 }, a, b))

  expect(order(view)).toEqual(['a', 'c', 'b'])

  view.resolve(PlaceThreads, [{ thread: c.id, position: 50 }])

  expect(order(view)).toEqual(['a', 'c', 'b'])

  view
    .resolve(PlaceThreads, [{ thread: c.id, position: 35 }])
    .loaded('workspace', listed(a, { ...c, position: 35 }, b))
    .subscription('reflected-thread-change-2', AppMessage.ReflectedThreadChange({ sequence: 2 }))

  expect(view.model.threadChanges).toEqual([])
  expect(order(view)).toEqual(['a', 'c', 'b'])
})

test('orders pending moves and pins by when they were made', () => {
  const view = story(a, b, c)
    .send(drop(c, a, 'Above'))
    .keepPending(PlaceThreads)
    .send(AppMessage.PickedThreadAction({ id: a.id, action: 'Pin' }))
    .keepPending(PinThread)
    .send(AppMessage.PickedThreadAction({ id: b.id, action: 'Pin' }))
    .keepPending(PinThread)

  expect(order(view)).toEqual(['b', 'a', 'c'])
})

test('reports only the refusal of the latest move of a thread', () => {
  const view = story(a, b, c)
    .send(drop(c, a, 'Above'))
    .keepPending(PlaceThreads)
    .send(drop(c, a, 'Below'))
    .fail(PlaceThreads, unavailable)

  expect(view.model.threadActionFailure).toBeNull()
  expect(order(view)).toEqual(['a', 'c', 'b'])

  view.fail(PlaceThreads, unavailable)

  expect(view.model.threadActionFailure?.id).toBe(c.id)
  expect(order(view)).toEqual(['a', 'b', 'c'])
})

test('follows the list once it has a move, even before the reply and after the anchor moved', () => {
  const view = story(a, b, c)
    .send(drop(c, a, 'Above'))
    .keepPending(PlaceThreads)
    .loaded('workspace', listed({ ...c, position: 50 }, b, { ...a, position: 5 }))

  expect(order(view)).toEqual(['c', 'b', 'a'])
})

test('drops an earlier move once the list has the later one', () => {
  const pin = thread('pin', 60, { pinnedAt: 1 })

  const view = story(pin, a, c)
    .send(AppMessage.PickedThreadAction({ id: c.id, action: 'Pin' }))
    .keepPending(PinThread)
    .send(drop(c, pin, 'Below'))
    .keepPending(PlaceThreads)
    .send(drop(c, pin, 'Above'))
    .keepPending(PlaceThreads)
    .resolve(PinThread, Component.noop)
    .resolve(PlaceThreads, [{ thread: c.id, position: 50 }])
    .resolve(PlaceThreads, [{ thread: c.id, position: 70 }])
    .loaded('workspace', listed({ ...c, pinnedAt: 2, position: 70 }, pin, a))

  expect(order(view)).toEqual(['c', 'pin', 'a'])
})

const inGroup = (id: string, position: number) => thread(id, position, { group: api })

const groupOf = ({ model, queries }: ReturnType<typeof story>, id: ThreadId) => {
  if (queries.workspace._tag !== 'Success') {
    throw new Error('Workspace is not loaded')
  }

  return liveSidebar(
    queries.workspace.value,
    queries.thread,
    a.id,
    model.threadChanges,
  ).threads.find((row) => row.id === id)?.group
}

test('keeps a pending group through a menu move and after a refused queued drop out of it', () => {
  const x = inGroup('x', 60)
  const y = inGroup('y', 50)

  const view = story(x, y, a, c)
    .send(drop(c, y, 'Below', api.id))
    .keepPending(PlaceThreads)
    .send(AppMessage.MovedThread({ id: c.id, side: 'Above' }))
    .keepPending(PlaceThreads)

  expect(groupOf(view, c.id)).toEqual(api)
  expect(order(view)).toEqual(['a', 'x', 'c', 'y'])

  view.send(drop({ ...c, group: api }, a, 'Above'))

  expect(groupOf(view, c.id)).toBeUndefined()

  view
    .resolve(PlaceThreads, [{ thread: c.id, position: 45 }])
    .resolve(PlaceThreads, [{ thread: c.id, position: 55 }])

  expect(groupOf(view, c.id)).toBeUndefined()

  view.fail(PlaceThreads, unavailable)

  expect(groupOf(view, c.id)).toEqual(api)
  expect(order(view)).toEqual(['a', 'x', 'c', 'y'])
})

test('removes a thread from the group that a pending drop gave it', () => {
  const x = inGroup('x', 60)

  const view = story(x, a, c)
    .send(drop(c, x, 'Below', api.id))
    .keepPending(PlaceThreads)
    .send(AppMessage.PickedRowGroup({ id: c.id, action: 'Remove' }))
    .keepPending(ChangeThreadGroup)

  expect(groupOf(view, c.id)).toBeUndefined()
})

test('moves a pin past the next visible pin when a collapsed group hides one between them', () => {
  const first = thread('first', 90, { pinnedAt: 1 })
  const hidden = thread('hidden', 80, { pinnedAt: 1, group: api })
  const last = thread('last', 70, { pinnedAt: 1 })

  const view = story(first, hidden, last, a)
    .send(AppMessage.ToggledProject({ project: JSON.stringify([project, api.id]) }))
    .send(AppMessage.MovedThread({ id: first.id, side: 'Below' }))
    .keepPending(PlaceThreads)

  expect(order(view)).toEqual(['hidden', 'last', 'first', 'a'])
})

test('joins the group of the row it is dropped on', () => {
  const member = { ...a, group: api }

  const view = story(member, b, c)
    .send(drop(c, member, 'Below', 'api'))
    .keepPending(PlaceThreads)

  expect(order(view)).toEqual(['b', 'a', 'c'])
})

test('moves a thread one place within its own list from the menu and ignores the ends', () => {
  const pin = thread('pin', 60, { pinnedAt: 1 })
  const grouped = thread('grouped', 35, { group: api })
  const view = story(pin, a, grouped, b, c)

  view.send(AppMessage.MovedThread({ id: a.id, side: 'Above' }))

  expect(view.model.threadChanges).toEqual([])

  view.send(AppMessage.MovedThread({ id: a.id, side: 'Below' })).keepPending(PlaceThreads)

  expect(order(view)).toEqual(['pin', 'b', 'a', 'c', 'grouped'])
})

test('sends nothing for a drop that leaves the list as it is', () => {
  const view = story(a, b, c).send(drop(b, a, 'Below'))

  expect(view.model.threadChanges).toEqual([])
})
