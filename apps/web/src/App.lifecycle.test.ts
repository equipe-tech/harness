import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { escapeMessage } from './app-escape.ts'
import { ChangeThreadLifecycle } from './app-lifecycle.ts'
import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { UnarchiveThread } from './workspace/components/ThreadArchive.ts'
import type { LifecycleAction } from './workspace/lifecycle-actions.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const first: ThreadSummary = {
  id: ThreadId.make('docs'),
  title: 'Docs',
  project: '/work',
  projectName: 'Work',
  provider: 'Codex',
  status: 'Idle',
  lifecycleSequence: 7,
  lastActivityAt: null,
}

const active: ThreadLifecycle = { state: 'Active', revision: 'active', at: 10 }
const completed: ThreadLifecycle = { state: 'Completed', revision: 'done', at: 40 }

const snoozed: ThreadLifecycle = {
  state: 'Snoozed',
  revision: 'later',
  at: 20,
  until: 6000,
  wakeOnResult: false,
}

const second = {
  ...first,
  id: ThreadId.make('api'),
  title: 'API',
  lifecycle: active,
  lifecycleSequence: 9,
}

const third: ThreadSummary = { ...first, id: ThreadId.make('job'), title: 'Job', status: 'Running' }
const workspace = { preview: false, threads: [first, second, third] }

const start = (row: ThreadSummary = first) =>
  Story.start(AppNoDeps, { selected: first.id })
    .loaded('workspace', { ...workspace, threads: [row, second, third] })
    .loaded('thread', threadDetail(row))
    .send(AppMessage.UpdatedSidebarTime({ now: 100 }))

const ask = (action: LifecycleAction, ids: ReadonlyArray<ThreadId> = [first.id]) =>
  AppMessage.RequestedLifecycle({ action, ids })

const confirm = AppMessage.ConfirmedLifecycle({ request: 1 })
const undo = AppMessage.RequestedLifecycleUndo({ request: 1 })

const command = (revision: string | null, change: LifecycleRequest['change']) =>
  issued(ChangeThreadLifecycle.make({ id: first.id, revision, sequence: 7, change }))

const completeSecond = issued(
  ChangeThreadLifecycle.make({
    id: second.id,
    sequence: 9,
    revision: 'active',
    change: { _tag: 'Complete' },
  }),
)

const selected = () =>
  start()
    .send(AppMessage.PickedSelection({ id: first.id, mode: 'Toggle' }))
    .send(AppMessage.PickedSelection({ id: second.id, mode: 'Toggle' }))
    .send(AppMessage.PickedSelection({ id: third.id, mode: 'Toggle' }))

const all = [first.id, second.id, third.id]

test('rechecks reviewed membership, lifecycle tokens and event sequences before any bulk write', () => {
  for (const changed of [
    { ...second, group: { id: 'other', name: 'Other' } },
    { ...second, lifecycle: { ...active, revision: 'different' } },
    { ...second, lifecycleSequence: 11 },
  ]) {
    const story = selected()
      .send(ask('Snooze', all))
      .expectNone()
      .loaded('workspace', { ...workspace, threads: [first, changed, third] })
      .send(confirm)
      .expectNone()

    expect(story.model.lifecycleBatch?.phase).toBe('Changed')
  }

  selected().send(ask('Snooze', all)).send(AppMessage.ClearedSelection()).send(confirm).expectNone()

  start()
    .send(ask('Complete', [first.id, second.id]))
    .expectNone()
})

test('refuses missing, pending, disconnected and preview targets without a lifecycle command', () => {
  start()
    .send(ask('Complete', [ThreadId.make('gone')]))
    .expectNone()

  start({ ...first, starting: true })
    .send(ask('Never'))
    .expectNone()

  start()
    .loaded('workspace', { ...workspace, preview: true })
    .loaded('thread', threadDetail(first))
    .send(ask('Complete'))
    .expectNone()

  start()
    .loaded('workspace', { ...workspace, reconnecting: true })
    .send(ask('Never'))
    .expectNone()

  start()
    .send(ask('Complete'))
    .keepPending(ChangeThreadLifecycle)
    .send(ask('Never'))
    .send(undo)
    .expectExact(command(null, { _tag: 'Complete' }))
})

test('undo targets only confirmed successes after mixed bulk results, even before the live echo', () => {
  const a = command(null, { _tag: 'Complete' })
  const b = completeSecond

  const story = selected()
    .send(ask('Complete', all))
    .expectExact(a, b)
    .keepPending(a)
    .keepPending(b)
    .resolve(b, completed)
    .send(undo)
    .expectExact(a)

  expect(story.model.lifecycleBatch?.phase).toBe('Pending')

  story.fail(a, new WorkspaceError({ reason: 'Busy' }))

  expect(story.model.lifecycleBatch?.items).toMatchObject([
    { id: first.id, error: 'Busy' },
    { id: second.id, receipt: completed },
    { id: third.id, blocked: 'Run still open' },
  ])

  story
    .send(undo)
    .expectExact(
      issued(
        ChangeThreadLifecycle.make({
          id: second.id,
          sequence: 9,
          revision: 'done',
          change: { _tag: 'Reopen' },
        }),
      ),
    )
    .resolve(ChangeThreadLifecycle, active)
    .send(undo)
    .send(AppMessage.RequestedLifecycleUndo({ request: 2 }))
    .expectNone()
})

test('does not undo a replacement revision or intervening activity, even if the same state is visible', () => {
  for (const changed of [
    { ...first, lifecycle: { ...completed, revision: 'new' } },
    { ...first, lifecycle: completed, lifecycleSequence: 8 },
  ]) {
    start()
      .send(ask('Complete'))
      .keepPending(ChangeThreadLifecycle)
      .loaded('workspace', { ...workspace, threads: [changed, second] })
      .resolve(ChangeThreadLifecycle, completed)
      .send(undo)
      .expectNone()
  }
})

test('advances after completion, not after failure or manual navigation', () => {
  const advance = ask('CompleteNext')

  start()
    .send(advance)
    .expectExact(command(null, { _tag: 'Complete' }))
    .loaded('workspace', {
      ...workspace,
      threads: [{ ...first, lifecycle: completed }, second, third],
    })
    .resolve(ChangeThreadLifecycle, completed)
    .expectExact(RememberThread.make({ id: second.id }))

  start()
    .send(advance)
    .fail(ChangeThreadLifecycle, new WorkspaceError({ reason: 'OpenRun' }))
    .expectNone()

  const moved = start()
    .send(advance)
    .keepPending(ChangeThreadLifecycle)
    .send(AppMessage.PickedThread({ id: third.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))
    .resolve(ChangeThreadLifecycle, completed)
    .expectNone()

  expect(moved.model.selected).toBe(third.id)
})

test('stays on the completed thread with its result when the captured next thread was snoozed', () => {
  const story = start()
    .send(ask('CompleteNext'))
    .expectExact(command(null, { _tag: 'Complete' }))

  expect(story.model.lifecycleBatch?.advance?.next).toBe(second.id)

  story
    .loaded('workspace', {
      ...workspace,
      threads: [{ ...first, lifecycle: completed }, { ...second, lifecycle: snoozed }, third],
    })
    .resolve(ChangeThreadLifecycle, completed)
    .expectNone()

  expect(story.model.selected).toBe(first.id)
  expect(story.model.lifecycleBatch?.phase).toBe('Results')
  expect(story.model.lifecycleBatch?.items[0]?.receipt).toEqual(completed)
})

test('keeps a conversation opened by default after Complete unless the user moves on', () => {
  const done = { ...workspace, threads: [{ ...first, lifecycle: completed }, second, third] }

  const complete = () =>
    Story.start(AppNoDeps, { selected: null })
      .loaded('workspace', workspace)
      .loaded('thread', threadDetail(first))
      .send(ask('Complete'))
      .keepPending(ChangeThreadLifecycle)

  const kept = complete().loaded('workspace', done).resolve(ChangeThreadLifecycle, completed)

  expect(kept.model.selected).toBe(first.id)

  const moved = complete()
    .send(AppMessage.PickedThread({ id: second.id }))
    .resolve(RememberThread, undefined)
    .loaded('workspace', done)
    .loaded('thread', threadDetail(second))
    .resolve(ChangeThreadLifecycle, completed)

  expect(moved.model.selected).toBe(second.id)
})

test('ignores late lifecycle messages and keeps archive undo independent', () => {
  const story = start()
    .loaded('workspace', { ...workspace, threads: [first, second, { ...third, archivedAt: 10 }] })
    .given((model) => ({
      ...model,
      archiveNotice: {
        threads: [{ id: third.id, title: third.title }],
        sequence: 5,
        reopens: null,
      },
    }))
    .send(ask('Never'))
    .expectExact(command(null, { _tag: 'Automatic', never: true }))
    .resolve(ChangeThreadLifecycle, { ...active, never: true })
    .send(undo)
    .keepPending(ChangeThreadLifecycle)
    .send(
      AppMessage.SettledLifecycle({
        request: 1,
        id: first.id,
        revision: null,
        receipt: completed,
        error: null,
      }),
    )
    .send(AppMessage.DismissedLifecycle({ request: 1 }))
    .expectExact(command('active', { _tag: 'Automatic', never: false }))

  expect(story.model.lifecycleBatch?.phase).toBe('Pending')

  story
    .resolve(ChangeThreadLifecycle, { ...active, revision: 'inherited' })
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(issued(UnarchiveThread.make({ id: third.id })))
})

test('restores the original wake policy when undoing Wake, rescheduling or completing a snooze', () => {
  const row = { ...first, lifecycle: snoozed }
  const restore = command('active', { _tag: 'Snooze', until: 6000, wakeOnResult: false })

  start(row)
    .send(ask('Wake'))
    .expectExact(command('later', { _tag: 'Wake' }))
    .resolve(ChangeThreadLifecycle, active)
    .send(undo)
    .expectExact(restore)

  start(row)
    .send(ask('Snooze'))
    .send(confirm)
    .expectExact(command('later', { _tag: 'Snooze', until: 3_600_100, wakeOnResult: true }))
    .resolve(ChangeThreadLifecycle, {
      ...snoozed,
      revision: 'moved',
      until: 3_600_100,
      wakeOnResult: true,
    })
    .send(undo)
    .expectExact(command('moved', { _tag: 'Snooze', until: 6000, wakeOnResult: false }))

  start(row)
    .send(ask('Complete'))
    .resolve(ChangeThreadLifecycle, completed)
    .send(undo)
    .expectExact(command('done', { _tag: 'Reopen', snooze: { until: 6000, wakeOnResult: false } }))
    .keepPending(ChangeThreadLifecycle)
    .send(AppMessage.OpenedSettings())
    .resolve(ChangeThreadLifecycle, snoozed)
    .expectNone()
})

test('offers only the target quota reset and cancels the picker on Escape', () => {
  const story = start()
    .loaded('thread', {
      ...threadDetail(first),
      meters: { quota: { window: 300, observedAt: 50, resetsAt: 700, usedPercent: 100 } },
    })
    .send(ask('Snooze', [second.id]))

  expect(story.model.lifecycleBatch?.snooze.quota).toBeNull()

  expect(escapeMessage(story.model, undefined, AsyncResult.success(workspace))).toEqual(
    AppMessage.DismissedLifecycle({ request: 1 }),
  )

  story
    .send(AppMessage.DismissedLifecycle({ request: 1 }))
    .send(ask('Snooze'))
    .send(AppMessage.PickedSnooze({ request: 2, preset: 'Quota' }))
    .send(AppMessage.ConfirmedLifecycle({ request: 2 }))
    .expectExact(command(null, { _tag: 'Snooze', until: 700, wakeOnResult: true }))
})

test('rejects past custom dates and submits the last picker choice with honest pending and undo controls', () => {
  threadScene(workspace)(threadDetail(first))
    .expectMount(blankEditor)
    .subscription('sidebar-clock', AppMessage.UpdatedSidebarTime({ now: 1_900_000_000_000 }))
    .childEmit(Menu, 'thread-menu-docs', MenuEvents.Picked({ value: 'Snooze' }))
    .click(button('Custom'))
    .type(HtmlLocator.label('Wake time (local)'), '2001-04-03T12:34')
    .expect(button('Snooze (1)'))
    .toBeDisabled()
    .type(HtmlLocator.label('Wake time (local)'), '2035-04-03T12:34')
    .expect(button('Snooze (1)'))
    .toBeDisabled(false)
    .click(button('Indefinitely'))
    .click(button('Wake on result: On'))
    .click(button('Snooze (1)'))
    .expectExact(command(null, { _tag: 'Snooze', until: null, wakeOnResult: false }))
    .expect(button('Undo'))
    .toBeAbsent()
    .resolve(ChangeThreadLifecycle, { state: 'Snoozed', at: 200, revision: 'indefinite' })
    .click(button('Undo'))
    .expectExact(command('indefinite', { _tag: 'Wake' }))
})

test('reverses Reopen and Inherit against their own receipts, never a later opt-out', () => {
  start({ ...first, lifecycle: completed })
    .send(ask('Reopen'))
    .expectExact(command('done', { _tag: 'Reopen' }))
    .resolve(ChangeThreadLifecycle, active)
    .send(undo)
    .expectExact(command('active', { _tag: 'Complete' }))

  const excluded = { ...first, lifecycle: { ...active, revision: 'excluded', never: true } }

  start(excluded)
    .send(ask('Inherit'))
    .expectExact(command('excluded', { _tag: 'Automatic', never: false }))
    .resolve(ChangeThreadLifecycle, active)
    .send(undo)
    .expectExact(command('active', { _tag: 'Automatic', never: true }))

  start(excluded).send(ask('Never')).send(undo).expectNone()
})

test('leaves expired Wake alone and lets the server atomically reopen an expired snooze', () => {
  const row = { ...first, lifecycle: snoozed }

  start(row)
    .send(ask('Wake'))
    .resolve(ChangeThreadLifecycle, active)
    .send(AppMessage.UpdatedSidebarTime({ now: 6000 }))
    .send(undo)
    .expectNone()

  start(row)
    .send(ask('Complete'))
    .resolve(ChangeThreadLifecycle, completed)
    .send(AppMessage.UpdatedSidebarTime({ now: 6000 }))
    .send(undo)
    .expectExact(command('done', { _tag: 'Reopen', snooze: { until: 6000, wakeOnResult: false } }))
    .resolve(ChangeThreadLifecycle, active)
    .expectNone()
})

const running: ThreadSummary = { ...first, status: 'Running', runStartedAt: 1 }

test('keeps the reviewed event sequence through streaming snooze, Undo Wake and Undo Snooze', () => {
  const progress = { ...running, lifecycleSequence: 10 }

  start(running)
    .send(ask('Snooze'))
    .loaded('workspace', { ...workspace, threads: [progress, second] })
    .send(confirm)
    .expectExact(command(null, { _tag: 'Snooze', until: 3_600_100, wakeOnResult: true }))
    .resolve(ChangeThreadLifecycle, snoozed)
    .loaded('workspace', {
      ...workspace,
      threads: [{ ...progress, lifecycle: snoozed, lifecycleSequence: 135 }, second],
    })
    .send(undo)
    .expectExact(command('later', { _tag: 'Wake' }))

  start({ ...running, lifecycle: snoozed })
    .send(ask('Wake'))
    .resolve(ChangeThreadLifecycle, active)
    .loaded('workspace', { ...workspace, threads: [{ ...progress, lifecycle: active }, second] })
    .send(undo)
    .expectExact(command('active', { _tag: 'Snooze', until: 6000, wakeOnResult: false }))
})

test('refuses a different stream, moved thread, new question, result, revision or oversized event gap', () => {
  const changes: ReadonlyArray<Partial<ThreadSummary>> = [
    { runStartedAt: 40 },
    { group: { id: 'ops', name: 'Operations' } },
    { status: 'Waiting' },
    { status: 'Done' },
    { lifecycle: active },
    { lifecycleSequence: 136 },
  ]

  for (const change of changes) {
    const row = { ...running, lifecycleSequence: 9, ...change }

    start(running)
      .send(ask('Snooze'))
      .loaded('workspace', { ...workspace, threads: [row, second] })
      .send(confirm)
      .expectNone()
  }
})

test('completes a selection at once and reports only the running thread, not one already completed', () => {
  const finished = { ...first, id: ThreadId.make('old'), title: 'Old', lifecycle: completed }
  const threads = [first, second, third, finished]

  const story = threads.reduce(
    (story, { id }) => story.send(AppMessage.PickedSelection({ id, mode: 'Toggle' })),
    start()
      .loaded('workspace', { ...workspace, threads })
      .send(AppMessage.ToggledShelf({ shelf: 'Completed' })),
  )

  story
    .send(
      ask(
        'Complete',
        threads.map(({ id }) => id),
      ),
    )
    .expectExact(command(null, { _tag: 'Complete' }), completeSecond)

  expect(story.model.selection).toBeNull()

  expect(story.model.lifecycleBatch?.items.map(({ id, blocked }) => [id, blocked])).toEqual([
    [first.id, null],
    [second.id, null],
    [third.id, 'Run still open'],
  ])
})
