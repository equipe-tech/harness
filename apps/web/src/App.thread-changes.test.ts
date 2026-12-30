import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { liveSidebar } from './app-queries.ts'
import { issued, threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { DeleteThread, GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { shownPrompt } from './workspace/deletion-prompts.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { sidebarOrder } from './workspace/sidebar-order.ts'
import { MarkThreadUnread, PinThread, RenameThread } from './workspace/thread-organization.ts'

const id = ThreadId.make('design')

const first: ThreadSummary = {
  id,
  project: '/project',
  projectName: 'Project',
  title: 'Design',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const next = { ...first, id: ThreadId.make('release'), title: 'Release' }
const pinned = { ...next, pinnedAt: 42 }
const workspace = { threads: [first, pinned], preview: false }

const story = () =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(first))

const titles = ({ model, queries }: ReturnType<typeof story>) => {
  if (queries.workspace._tag !== 'Success') {
    throw new Error('Expected a workspace')
  }

  const shown = liveSidebar(queries.workspace.value, queries.thread, id, model.threadChanges)

  return sidebarOrder(shown, model).map((entry) => entry.title)
}

const rename = (view: ReturnType<typeof story>, title: string, target = id) =>
  view
    .send(AppMessage.PickedThreadAction({ id: target, action: 'Rename' }))
    .send(AppMessage.EditedThreadTitle({ title }))
    .send(AppMessage.SubmittedThreadTitle())

const refused = new WorkspaceError({ reason: 'Unavailable' })

test('uses the trimmed rename immediately, recovers an editable draft on failure and accepts a later title', () => {
  const view = rename(story(), '  Plan  ').expectExact(
    issued(RenameThread.make({ id, title: 'Plan' })),
  )

  expect(view.model.threadRename).toBeNull()
  expect(titles(view)).toEqual(['Release', 'Plan'])

  view.fail(RenameThread, refused)

  expect(titles(view)).toEqual(['Release', 'Design'])

  expect(view.model.threadRename).toMatchObject({
    draft: 'Plan',
    error: 'Unavailable',
    saving: false,
  })

  view
    .send(AppMessage.SubmittedThreadTitle())
    .resolve(RenameThread, Component.noop)
    .loaded('workspace', { threads: [first, next], preview: false })

  expect(titles(view)).toEqual(['Plan', 'Release'])

  view
    .loaded('workspace', { threads: [{ ...first, title: 'Plan' }, next], preview: false })
    .subscription('reflected-thread-change-2', AppMessage.ReflectedThreadChange({ sequence: 2 }))
    .loaded('workspace', { threads: [{ ...first, title: 'Newer title' }, next], preview: false })

  expect(titles(view)).toEqual(['Newer title', 'Release'])
})

test('keeps a newer rename over an expired rename’s late snapshot', () => {
  const view = rename(story(), 'Earlier').resolve(RenameThread, Component.noop)

  rename(view, 'Latest')
    .keepPending(RenameThread)
    .subscription(
      'thread-change-1-sent',
      AppMessage.ExpiredThreadChange({ sequence: 1, sending: false }),
    )
    .loaded('workspace', { ...workspace, threads: [{ ...first, title: 'Earlier' }, pinned] })

  expect(titles(view)).toEqual(['Release', 'Latest'])

  view.resolve(RenameThread, Component.noop)

  expect(titles(view)).toEqual(['Release', 'Latest'])
})

test('an unrelated snapshot cannot settle a rename or hide its refusal', () => {
  const view = rename(story(), 'Local')
    .keepPending(RenameThread)
    .loaded('workspace', { ...workspace, threads: [{ ...first, title: 'Remote' }, pinned] })

  expect(titles(view)).toEqual(['Release', 'Local'])

  view.fail(RenameThread, refused)

  expect(titles(view)).toEqual(['Release', 'Remote'])
  expect(view.model.threadRename).toMatchObject({ draft: 'Local', error: 'Unavailable' })
})

test('reports late rename and pin refusals after their visual changes expire', () => {
  const view = rename(story(), 'Recover me')
    .keepPending(RenameThread)
    .send(AppMessage.PickedThreadAction({ id, action: 'Pin' }))
    .keepPending(PinThread)
    .subscription(
      'thread-change-1-sending',
      AppMessage.ExpiredThreadChange({ sequence: 1, sending: true }),
    )
    .subscription(
      'thread-change-2-sending',
      AppMessage.ExpiredThreadChange({ sequence: 2, sending: true }),
    )

  expect(titles(view)).toEqual(['Release', 'Design'])

  view.fail(RenameThread, refused).fail(PinThread, refused)

  expect(view.model.threadRename).toMatchObject({ draft: 'Recover me', error: 'Unavailable' })
  expect(view.model.threadActionFailure).toEqual({ id, action: 'Pin', reason: 'Unavailable' })
})

test('uses the newest pending pin and accepts a repin when the unpin snapshot beats its response', () => {
  const view = story()
    .send(AppMessage.PickedThreadAction({ id, action: 'Pin' }))
    .resolve(PinThread, Component.noop)

  expect(titles(view)).toEqual(['Design', 'Release'])

  view
    .send(AppMessage.PickedThreadAction({ id, action: 'Unpin' }))
    .expectExact(issued(PinThread.make({ id, pinned: false })))
    .keepPending(PinThread)
    .loaded('workspace', { threads: [{ ...first, pinnedAt: 43 }, pinned], preview: false })
    .subscription('reflected-thread-change-1', AppMessage.ReflectedThreadChange({ sequence: 1 }))

  expect(titles(view)).toEqual(['Release', 'Design'])

  view
    .loaded('workspace', workspace)
    .subscription('reflected-thread-change-2', AppMessage.ReflectedThreadChange({ sequence: 2 }))
    .loaded('workspace', { threads: [{ ...first, pinnedAt: 50 }, pinned], preview: false })
    .resolve(PinThread, Component.noop)

  expect(titles(view)).toEqual(['Design', 'Release'])
})

test('moves an unpinned thread to the top before the server confirms its position', () => {
  const view = story()
    .loaded('workspace', { threads: [first, pinned], preview: false })
    .send(AppMessage.PickedThreadAction({ id: pinned.id, action: 'Unpin' }))
    .keepPending(PinThread)

  expect(titles(view)).toEqual(['Release', 'Design'])
})

test('lists the latest of two pending unpins first', () => {
  const view = story()
    .loaded('workspace', { threads: [{ ...first, pinnedAt: 50 }, pinned], preview: false })
    .send(AppMessage.PickedThreadAction({ id, action: 'Unpin' }))
    .keepPending(PinThread)
    .send(AppMessage.PickedThreadAction({ id: pinned.id, action: 'Unpin' }))
    .keepPending(PinThread)

  expect(titles(view)).toEqual(['Release', 'Design'])
})

test('queues renames of one thread and settles overlapping pins in order while showing the latest intent', () => {
  const view = rename(story(), 'Earlier').keepPending(RenameThread)

  rename(view, 'Latest').keepPending(RenameThread)

  view
    .send(AppMessage.PickedThreadAction({ id, action: 'Pin' }))
    .keepPending(PinThread)
    .send(AppMessage.PickedThreadAction({ id, action: 'Unpin' }))
    .keepPending(PinThread)

  expect(titles(view)).toEqual(['Release', 'Latest'])

  rename(view, 'Notes', next.id)
    .keepPending(RenameThread)
    .send(AppMessage.PickedThreadAction({ id: next.id, action: 'Unpin' }))

  expect(view.pending.map(({ status }) => status)).toEqual([
    'running',
    'queued',
    'running',
    'running',
    'running',
    'running',
  ])

  view
    .resolve(issued(RenameThread.make({ id: next.id, title: 'Notes' })), Component.noop)
    .fail(issued(PinThread.make({ id: next.id, pinned: false })), refused)
    .resolve(issued(RenameThread.make({ id, title: 'Earlier' })), Component.noop)
    .resolve(issued(PinThread.make({ id, pinned: true })), Component.noop)

  expect(view.pending.map(({ status }) => status)).toEqual(['running', 'running'])
  expect(titles(view)).toEqual(['Notes', 'Latest'])

  view
    .resolve(issued(RenameThread.make({ id, title: 'Latest' })), Component.noop)
    .resolve(issued(PinThread.make({ id, pinned: false })), Component.noop)
    .loaded('workspace', {
      threads: [{ ...first, title: 'Earlier', pinnedAt: 43 }, pinned],
      preview: false,
    })

  expect(titles(view)).toEqual(['Notes', 'Latest'])
})

test('keeps a later rename visible when the first rename fails and its snapshot never arrives', () => {
  const view = rename(story(), 'Earlier').keepPending(RenameThread)

  rename(view, 'Latest').fail(issued(RenameThread.make({ id, title: 'Earlier' })), refused)

  expect(view.pending.map(({ status }) => status)).toEqual(['running'])
  expect(titles(view)).toEqual(['Release', 'Latest'])

  view.resolve(RenameThread, Component.noop)

  expect(titles(view)).toEqual(['Release', 'Latest'])
  expect(view.model.threadRename).toBeNull()
})

test('rolls a refused queued unpin back to the successful pin before the watcher catches up', () => {
  const view = story()
    .send(AppMessage.PickedThreadAction({ id, action: 'Pin' }))
    .keepPending(PinThread)
    .send(AppMessage.PickedThreadAction({ id, action: 'Unpin' }))
    .resolve(issued(PinThread.make({ id, pinned: true })), Component.noop)

  expect(titles(view)).toEqual(['Release', 'Design'])

  view.fail(issued(PinThread.make({ id, pinned: false })), refused)

  expect(titles(view)).toEqual(['Design', 'Release'])

  expect(view.model.threadActionFailure).toMatchObject({
    id,
    action: 'Unpin',
    reason: 'Unavailable',
  })
})

test('keeps the badge after the unread echo and releases it for a new completion at the same time', () => {
  const seen: ThreadSummary = { ...first, alert: { kind: 'Done', sequence: 4 } }
  const listed = { threads: [seen], preview: false }
  const detail = { ...threadDetail(seen), sequence: 4 }

  const view = Story.start(AppNoDeps, { selected: null })
    .loaded('workspace', listed)
    .loaded('thread', detail)
    .send(AppMessage.PickedThreadAction({ id, action: 'MarkUnread' }))
    .keepPending(MarkThreadUnread)
    .loaded('thread', { ...detail, status: 'Done' })
    .subscription('reflected-thread-change-1', AppMessage.ReflectedThreadChange({ sequence: 1 }))
    .resolve(MarkThreadUnread, Component.noop)
    .send(AppMessage.ChangedWindowFocus({ focused: false }))
    .send(AppMessage.ChangedWindowFocus({ focused: true }))

  expect(view.subscriptions).toContain('attention-1')

  view.loaded('thread', {
    ...detail,
    status: 'Done',
    sequence: 5,
    alert: { kind: 'Done', sequence: 5 },
  })

  expect(view.subscriptions).toContain('attention-0')
})

test('marks a seen failure unread immediately without losing its status, and rolls back a refusal', () => {
  const failure: ThreadSummary = {
    ...first,
    status: 'Failed',
    alert: { kind: 'Failed', sequence: 4, reason: 'InvalidRequest', paused: false },
    unseenFailure: false,
  }

  const listed = { threads: [failure], preview: false }
  const detail = { ...threadDetail(failure), sequence: 4 }

  const view = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', listed)
    .loaded('thread', detail)
    .send(AppMessage.PickedThreadAction({ id, action: 'MarkUnread' }))

  expect(liveSidebar(listed, view.queries.thread, id, view.model.threadChanges).threads).toEqual([
    { ...failure, unseenFailure: true },
  ])

  expect(view.subscriptions).toContain('attention-1')

  view.fail(MarkThreadUnread, refused)

  expect(view.subscriptions).toContain('attention-0')

  view
    .loaded('thread', { ...detail, unseenFailure: true })
    .loaded('workspace', { ...listed, threads: [{ ...failure, unseenFailure: true }] })

  expect(view.subscriptions).toContain('attention-0')
})

test('expires a pin on a silent watcher but ignores a timeout from before the reply', () => {
  const view = story()
    .send(AppMessage.PickedThreadAction({ id, action: 'Pin' }))
    .resolve(PinThread, Component.noop)
    .send(AppMessage.ExpiredThreadChange({ sequence: 1, sending: true }))

  expect(titles(view)).toEqual(['Design', 'Release'])

  view.subscription(
    'thread-change-1-sent',
    AppMessage.ExpiredThreadChange({ sequence: 1, sending: false }),
  )

  expect(titles(view)).toEqual(['Release', 'Design'])
})

test('shows a refused deletion after the review that replaced it', () => {
  const impact = { revision: 'reviewed', workers: 0, worktree: null }

  const view = story()
    .send(AppMessage.RequestedDelete({ id }))
    .resolve(GetThreadDeletion, impact)
    .send(AppMessage.ConfirmedDelete())
    .keepPending(DeleteThread)
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.RequestedDelete({ id: next.id }))
    .resolve(GetThreadDeletion, impact)
    .fail(DeleteThread, refused)

  expect(shownPrompt(view.model.deletions)).toMatchObject({ id: next.id, error: null })

  view.send(AppMessage.ClosedDeletion())

  expect(shownPrompt(view.model.deletions)).toMatchObject({ id, error: refused.reason })

  view.send(AppMessage.ClosedDeletion())

  expect(view.model.deletions).toEqual([])
})

const removable = {
  revision: 'reviewed',
  workers: 0,
  worktree: { path: '/work/design', state: 'Removable' as const, losses: [] },
}

test('reports a kept worktree after the workspace already dropped the thread', () => {
  const kept = { _tag: 'Kept', path: '/work/design', reason: 'Shared' } as const

  const view = story()
    .send(AppMessage.RequestedDelete({ id }))
    .resolve(GetThreadDeletion, removable)
    .send(AppMessage.ConfirmedDelete())
    .keepPending(DeleteThread)
    .loaded('recentThread', null)
    .keepPending('thread')
    .loaded('workspace', { threads: [pinned], preview: false })
    .subscription('reflected-thread-change-1', AppMessage.ReflectedThreadChange({ sequence: 1 }))

  expect(view.model.threadChanges).toEqual([])

  view.send(AppMessage.RequestedDelete({ id })).expectExact(DeleteThread)

  view.resolve(DeleteThread, kept)

  expect(shownPrompt(view.model.deletions)).toMatchObject({ id, sending: false, kept })
  expect(titles(view)).toEqual(['Release'])
})

test('never reopens a deleted selection from stale history or resurrects its pending edit on a late reply', () => {
  const view = story()
    .send(AppMessage.PickedThreadAction({ id, action: 'MarkUnread' }))
    .keepPending(MarkThreadUnread)
    .send(AppMessage.RequestedDelete({ id }))
    .resolve(GetThreadDeletion, { revision: 'design-revision', workers: 0, worktree: null })
    .send(AppMessage.ConfirmedDelete())

  expect(titles(view)).toEqual(['Release'])

  view
    .keepPending(DeleteThread)
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.ExpiredThreadChange({ sequence: 2, sending: true }))

  expect(titles(view)).toEqual(['Release'])

  view
    .resolve(DeleteThread, { _tag: 'None' })
    .fail(MarkThreadUnread, refused)
    .send(AppMessage.ExpiredThreadChange({ sequence: 2, sending: false }))

  expect(titles(view)).toEqual(['Release'])

  expect(view.queryInfo.find(({ name }) => name === 'thread')?.args).toEqual({
    id: next.id,
    preview: false,
  })

  expect(view.model.threadActionFailure).toBeNull()

  view
    .send(AppMessage.RestoredThreadFromHistory({ id }))
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.SteppedThread({ step: 'Next' }))

  expect(view.model.selected).toBe(next.id)
  expect(view.pending.some(({ command }) => command.name === RememberThread.key)).toBe(false)

  view
    .loaded('workspace', { threads: [pinned], preview: false })
    .subscription('reflected-thread-change-2', AppMessage.ReflectedThreadChange({ sequence: 2 }))

  expect(view.model.threadChanges).toEqual([])
})
