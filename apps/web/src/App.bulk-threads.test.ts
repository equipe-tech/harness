import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { issued, threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { bulkTargets } from './workspace/bulk-threads.ts'
import type { BulkAction } from './workspace/bulk-threads.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { MarkThreadRead, MarkThreadUnread, PinThread } from './workspace/thread-organization.ts'

const first: ThreadSummary = {
  id: ThreadId.make('first'),
  title: 'First',
  project: '/work',
  projectName: 'Work',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const second: ThreadSummary = {
  ...first,
  id: ThreadId.make('second'),
  title: 'Second',
  group: { id: 'api', name: 'Release' },
  status: 'Done',
  alert: { kind: 'Done', sequence: 7 },
}

const busy: ThreadSummary = {
  ...first,
  id: ThreadId.make('busy'),
  title: 'Busy',
  status: 'Waiting',
  alert: { kind: 'Waiting', sequence: 5, count: 1 },
  pinnedAt: 5,
}

const workspace = { preview: false, threads: [first, second, busy] }

const selection = {
  project: '/work',
  anchor: first.id,
  expectedMemberships: [
    { thread: first.id, group: null },
    { thread: second.id, group: 'api' },
    { thread: busy.id, group: null },
  ],
}

const start = (selected = first) =>
  Story.start(AppNoDeps, { selected: selected.id })
    .given((model) => ({ ...model, selection }))
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(selected))

const request = (story: ReturnType<typeof start>, action: BulkAction) => {
  const plan = bulkTargets(workspace, story.model, selection)?.(action)

  if (!plan) {
    throw new Error('Expected a valid selection')
  }

  return AppMessage.RequestedBulkThreads({ plan })
}

test('matches reversed pin replies by operation even if a live echo retires the optimistic pin', () => {
  const story = start()
  const pinFirst = issued(PinThread.make({ id: first.id, pinned: true }))
  const pinSecond = issued(PinThread.make({ id: second.id, pinned: true }))

  story
    .send(request(story, 'Pin'))
    .expectExact(pinFirst, pinSecond)
    .keepPending(pinFirst)
    .keepPending(pinSecond)
    .loaded('workspace', { preview: false, threads: [first, { ...second, pinnedAt: 8 }, busy] })
    .subscription('reflected-thread-change-2', AppMessage.ReflectedThreadChange({ sequence: 2 }))
    .resolve(pinSecond, Component.noop)

  expect(story.model.bulkThreads?.results).toEqual([
    { id: first.id, request: 1, pending: true, error: null },
    { id: second.id, request: 2, pending: false, error: null },
  ])

  story.fail(pinFirst, new WorkspaceError({ reason: 'NotFound' }))

  expect(story.model.bulkThreads?.results[0]).toMatchObject({
    id: first.id,
    pending: false,
    error: 'NotFound',
  })

  expect(story.model.threadChanges).toEqual([])
})

test('keeps the chosen result page while replies settle and ignores paging for an older batch', () => {
  const story = start()

  story
    .send(request(story, 'Pin'))
    .keepPending(PinThread)
    .keepPending(PinThread)
    .send(AppMessage.PagedBulkThreads({ request: 1, page: 1 }))
    .send(AppMessage.PagedBulkThreads({ request: 0, page: 2 }))
    .resolve(issued(PinThread.make({ id: first.id, pinned: true })), Component.noop)

  expect(story.model.bulkThreads).toMatchObject({
    page: 1,
    results: [
      { id: first.id, pending: false },
      { id: second.id, pending: true },
    ],
  })
})

test('unpins only pinned threads and marks only read results unread', () => {
  const unpin = start()
  const unread = start()

  unpin
    .send(request(unpin, 'Unpin'))
    .expectExact(issued(PinThread.make({ id: busy.id, pinned: false })))

  unread
    .send(request(unread, 'MarkUnread'))
    .expectExact(issued(MarkThreadUnread.make({ id: first.id })))
})

test('acknowledges the observed result, never a question or a newer unseen result', () => {
  const story = start()

  story
    .send(request(story, 'MarkRead'))
    .expectExact(issued(MarkThreadRead.make({ id: second.id, sequence: 7 })))
    .fail(MarkThreadRead, new WorkspaceError({ reason: 'Unavailable' }))

  expect(story.model.bulkThreads?.results).toEqual([
    { id: second.id, request: 1, pending: false, error: 'Unavailable' },
  ])

  const stale = request(story, 'MarkRead')

  story
    .loaded('workspace', {
      preview: false,
      threads: [first, { ...second, alert: { kind: 'Done', sequence: 8 } }, busy],
    })
    .send(stale)
    .expectNone()

  expect(story.model.bulkThreads?.phase).toBe('Changed')
})

test('refuses the whole reviewed archive when membership or eligibility changes', () => {
  const story = start()

  story.send(request(story, 'Archive')).expectNone()

  expect(story.model.bulkThreads?.phase).toBe('Review')

  story
    .loaded('workspace', {
      preview: false,
      threads: [first, { ...second, group: { id: 'ui', name: 'Release' } }, busy],
    })
    .send(AppMessage.ConfirmedBulkArchive({ request: 1 }))
    .expectNone()

  expect(story.model.bulkThreads?.phase).toBe('Changed')

  const changed = start()

  changed
    .send(request(changed, 'Archive'))
    .loaded('workspace', { preview: false, threads: [first, second, { ...busy, status: 'Idle' }] })
    .send(AppMessage.ConfirmedBulkArchive({ request: 1 }))
    .expectNone()

  expect(changed.model.bulkThreads?.phase).toBe('Changed')
})

test('archives only confirmed eligible rows, advances once and preserves failures on the original items', () => {
  const story = start()
  const active = issued(ArchiveThread.make({ id: first.id }))
  const other = issued(ArchiveThread.make({ id: second.id }))

  story.send(request(story, 'Archive')).expectNone()

  expect(story.model.bulkThreads?.plan.items[2]).toMatchObject({
    id: busy.id,
    blocked: 'Run still open',
  })

  story
    .send(AppMessage.ConfirmedBulkArchive({ request: 1 }))
    .expectExact(other, active, RememberThread.make({ id: busy.id, replace: true }))
    .resolve(RememberThread, undefined)
    .fail(other, new WorkspaceError({ reason: 'OpenRun' }))
    .resolve(active, { revision: 1, worktree: { _tag: 'None' } })

  expect(story.model.selected).toBe(busy.id)
  expect(story.model.selection).toBeNull()

  expect(story.model.bulkThreads?.results).toEqual([
    { id: second.id, request: 1, pending: false, error: 'OpenRun' },
    { id: first.id, request: 2, pending: false, error: null },
  ])
})
