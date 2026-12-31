import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { issued, threadDetail } from './app-scene.test-utils.ts'
import { groupingLocked } from './app-sidebar-groups.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { archivingCount, bulkTargets } from './workspace/bulk-threads.ts'
import type { BulkAction } from './workspace/bulk-threads.ts'
import { ArchiveThread, UnarchiveThread } from './workspace/components/ThreadArchive.ts'
import { lifecycleLocked } from './workspace/lifecycle-actions.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { selectionBusy } from './workspace/selection-actions.ts'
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

const refused = {
  id: busy.id,
  title: 'Busy',
  request: 0,
  pending: false,
  error: null,
  refusal: 'Run still open' as const,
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

  expect(story.model.bulkRuns[0]?.items).toEqual([
    { id: first.id, title: 'First', request: 1, pending: true, error: null },
    { id: second.id, title: 'Second', request: 2, pending: false, error: null },
  ])

  story.fail(pinFirst, new WorkspaceError({ reason: 'NotFound' }))

  expect(story.model.bulkRuns[0]?.items[0]).toMatchObject({
    id: first.id,
    pending: false,
    error: 'NotFound',
  })

  expect(story.model.threadChanges).toEqual([])
})

test('keeps the chosen failure page while replies settle and ignores paging for another batch', () => {
  const story = start()

  story
    .send(request(story, 'Pin'))
    .keepPending(PinThread)
    .keepPending(PinThread)
    .send(AppMessage.PagedBulkThreads({ request: 1, page: 1 }))
    .send(AppMessage.PagedBulkThreads({ request: 0, page: 2 }))
    .resolve(issued(PinThread.make({ id: first.id, pinned: true })), Component.noop)

  expect(story.model.bulkRuns[0]).toMatchObject({
    page: 1,
    items: [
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

  expect(story.model.bulkRuns[0]?.items).toEqual([
    { id: second.id, title: 'Second', request: 1, pending: false, error: 'Unavailable' },
  ])

  const stale = request(story, 'MarkRead')

  story
    .loaded('workspace', {
      preview: false,
      threads: [first, { ...second, alert: { kind: 'Done', sequence: 8 } }, busy],
    })
    .send(stale)
    .expectNone()

  expect(story.model.groupError).toBe('SelectionChanged')
})

test('refuses the whole archive when membership or eligibility changed before the click', () => {
  for (const threads of [
    [first, { ...second, group: { id: 'ui', name: 'Release' } }, busy],
    [first, second, { ...busy, status: 'Idle' as const }],
  ]) {
    const story = start()

    story
      .loaded('workspace', { preview: false, threads })
      .send(request(story, 'Archive'))
      .expectNone()

    expect(story.model.groupError).toBe('SelectionChanged')
    expect(story.model.bulkRuns).toEqual([])
  }
})

test('archives eligible rows at once, advances once and lists the running thread with the failures', () => {
  const story = start()
  const active = issued(ArchiveThread.make({ id: first.id }))
  const other = issued(ArchiveThread.make({ id: second.id }))

  story
    .send(request(story, 'Archive'))
    .expectExact(other, active, RememberThread.make({ id: busy.id, replace: true }))
    .resolve(RememberThread, undefined)
    .fail(other, new WorkspaceError({ reason: 'OpenRun' }))
    .resolve(active, { revision: 1, worktree: { _tag: 'None' } })

  expect(story.model.selected).toBe(busy.id)
  expect(story.model.selection).toBeNull()

  expect(story.model.bulkRuns[0]?.items).toEqual([
    { id: second.id, title: 'Second', request: 1, pending: false, error: 'OpenRun' },
    { id: first.id, title: 'First', request: 2, pending: false, error: null },
    refused,
  ])

  expect(story.model.archiveNotice?.threads).toEqual([{ id: first.id, title: 'First' }])

  story
    .resolve(RememberThread, undefined)
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.DismissedBulkThreads({ request: 1 }))

  expect(story.model.bulkRuns).toEqual([])
})

test('reports a captain with open work among the failures without opening its dialog', () => {
  const story = start()
  const captain = issued(ArchiveThread.make({ id: second.id }))

  story
    .send(request(story, 'Archive'))
    .resolve(RememberThread, undefined)
    .fail(captain, new WorkspaceError({ reason: 'CaptainHasWork' }))
    .keepPending(ArchiveThread)
    .keepPending('thread')
    .keepPending('recentThread')

  expect(story.model.captainArchive).toBeNull()
  expect(story.model.bulkRuns[0]?.items[0]).toMatchObject({ error: 'CaptainHasWork' })
})

const archiving = () => {
  const story = start()

  return story.send(request(story, 'Archive')).resolve(RememberThread, undefined)
}

test('keeps the other threads and the next selection usable while a bulk archive is in flight', () => {
  const story = archiving().keepPending(ArchiveThread).keepPending(ArchiveThread)

  expect(archivingCount(story.model.bulkRuns)).toBe(2)
  expect(selectionBusy(story.model)).toBe(false)
  expect(lifecycleLocked(story.model)).toBe(false)
  expect(groupingLocked(story.model)).toBe(false)

  story
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.PickedSelection({ id: busy.id, mode: 'Toggle' }))

  const plan = story.model.selection && bulkTargets(workspace, story.model, story.model.selection)

  if (!plan) {
    throw new Error('Expected a valid selection')
  }

  story
    .send(AppMessage.RequestedBulkThreads({ plan: plan('Unpin') }))
    .expectExact(
      ArchiveThread,
      ArchiveThread,
      issued(PinThread.make({ id: busy.id, pinned: false })),
    )
})

test('offers one Undo for the whole bulk archive only after its last reply', () => {
  const active = issued(ArchiveThread.make({ id: first.id }))
  const other = issued(ArchiveThread.make({ id: second.id }))

  const story = archiving()
    .keepPending(active)
    .resolve(other, { revision: 1, worktree: { _tag: 'None' } })

  expect(story.model.archiveNotice).toBeNull()

  story.resolve(active, { revision: 2, worktree: { _tag: 'None' } })

  expect(story.model.archiveNotice).toEqual({
    threads: [
      { id: second.id, title: 'Second' },
      { id: first.id, title: 'First' },
    ],
    reopens: first.id,
    sequence: 2,
  })

  story
    .resolve(RememberThread, undefined)
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(
      issued(UnarchiveThread.make({ id: first.id })),
      issued(UnarchiveThread.make({ id: second.id })),
      RememberThread.make({ id: first.id }),
    )

  expect(story.model.selected).toBe(first.id)
  expect(story.model.archiveNotice).toBeNull()
})

test('excludes a thread already reopened in a newer snapshot from bulk archive Undo', () => {
  const active = issued(ArchiveThread.make({ id: first.id }))
  const other = issued(ArchiveThread.make({ id: second.id }))

  const story = archiving()
    .keepPending(active)
    .loaded('workspace', { ...workspace, archiveRevision: 2 })
    .resolve(other, { revision: 1, worktree: { _tag: 'None' } })
    .resolve(active, { revision: 3, worktree: { _tag: 'None' } })

  expect(story.model.archiveNotice?.threads.map(({ id }) => id)).toEqual([first.id])

  story
    .resolve(RememberThread, undefined)
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(
      issued(UnarchiveThread.make({ id: first.id })),
      RememberThread.make({ id: first.id }),
    )
})
