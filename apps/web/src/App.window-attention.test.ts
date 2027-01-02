import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Subscription } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { AppEvents } from './app-definition.ts'
import { threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { AnnounceThread } from './settings/announce-thread.ts'
import {
  calm,
  directory,
  entry,
  id,
  moved,
  preferences,
  studio,
  waiting,
} from './window-attention.test-utils.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'
import { environmentPreview } from './workspace/environments.ts'

const parkedStudio = (focused: boolean, initialPreferences = preferences) =>
  Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: studio,
    parked: true,
    initialFocus: focused,
    initialPreferences,
  })
    .loaded('workspace', { preview: false, threads: [calm] })
    .keepPending('projects')
    .send(AppMessage.ObservedThreads())

type Parked = ReturnType<typeof parkedStudio>

const asks = (story: Parked, sequence: number) =>
  story
    .loaded('workspace', { preview: false, threads: [waiting(sequence)] })
    .send(AppMessage.ObservedThreads())

test.each([
  ['a toast in a focused window', true, preferences, 'Toast'],
  ['the system outside it', false, preferences, 'System'],
  ['sound when toasts are off', true, { ...preferences, inAppNotifications: false }, 'Sound'],
] as const)('a parked question uses %s', (_, focused, chosen, channel) => {
  const story = asks(parkedStudio(focused, { ...chosen, completionSound: 'Ping' }), 4)

  story.keepPending(AnnounceThread)

  expect(story.model.openAlerts.map((alert) => alert.channel)).toEqual([channel])
  expect(story.pending[0]?.command.args).toMatchObject({ content: { environment: 'Studio' } })
})

test('a parked environment follows the window focus after it was left', () => {
  const story = parkedStudio(true).subscription(
    'effect/ui/html/window:"blur"',
    AppMessage.ChangedWindowFocus({ focused: false }),
  )

  asks(story, 4).keepPending(AnnounceThread)

  expect(story.model.openAlerts.map(({ channel }) => channel)).toEqual(['System'])
})

const question = 'thread:Waiting:4:shared'
const retirement = Subscription.keyOf(`retire-${question}`)

test('a network drop keeps the alert of an open question, and only its answer retires it', () => {
  const story = asks(parkedStudio(true), 4).keepPending(AnnounceThread)

  story.loaded('workspace', { preview: false, threads: [waiting(4)], reconnecting: true })

  expect(story.subscriptions).not.toContain(retirement)

  story
    .send(AppMessage.ObservedThreads())
    .loaded('workspace', { preview: false, threads: [waiting(4)] })
    .keepPending('projects')
    .send(AppMessage.ObservedThreads())

  expect([story.pending.length, story.model.openAlerts.length]).toEqual([1, 1])

  story
    .loaded('workspace', { preview: false, threads: [calm] })
    .subscription(retirement, AppMessage.DismissedAlert({ key: question }))

  expect(story.model.openAlerts).toEqual([])
})

test.each([
  ['its node was removed', { state: 'Unavailable', reason: 'NotFound', stale: true }],
  ['its session ended', { state: 'Revalidate', reason: 'Pairing', stale: true }],
] as const)('a parked alert retires and opens nothing once %s', (_, lost) => {
  const story = asks(parkedStudio(true), 4)
    .keepPending(AnnounceThread)
    .send(moved(true, directory('studio', entry('Studio', lost))))

  expect(story.subscriptions).toContain(retirement)

  story
    .send(AppMessage.OpenedAlert({ key: question }))
    .send(AppMessage.ChangedVisibility({ visible: true }))

  expect(story.model.openAlerts).toEqual([])
})

test.each([
  ['its node was removed', { state: 'Unavailable', reason: 'NotFound', stale: true }],
  ['its session ended', { state: 'Revalidate', reason: 'Pairing', stale: true }],
] as const)('a question that lands after %s is never announced', (_, lost) => {
  const story = parkedStudio(true).send(moved(true, directory('studio', entry('Studio', lost))))

  asks(story, 4)

  expect([story.pending, story.model.openAlerts]).toEqual([[], []])
})

test('a parked question is announced once across switches', () => {
  const story = asks(parkedStudio(true), 4).keepPending(AnnounceThread)

  story
    .send(moved(false))
    .keepPending('thread')
    .keepPending('recentThread')
    .send(moved(true))
    .send(AppMessage.ObservedThreads())

  expect([story.pending.length, story.model.openAlerts.length]).toEqual([1, 1])
})

test('opening a parked alert addresses its own environment, and a resolved one opens nothing', () => {
  const story = asks(parkedStudio(true), 4).keepPending(AnnounceThread)
  const key = 'thread:Waiting:4:shared'

  story
    .send(AppMessage.OpenedAlert({ key }))
    .emitted(AppEvents.ChoseEnvironment({ id: 'studio', thread: id }))

  asks(story, 9)
    .keepPending(AnnounceThread)
    .loaded('workspace', { preview: false, threads: [calm] })
    .send(AppMessage.OpenedAlert({ key: 'thread:Waiting:9:shared' }))
    .send(AppMessage.ChangedVisibility({ visible: true }))
    .expectNone()

  expect(story.model.openAlerts).toEqual([])
})

test('an addressed toast is relayed to its owner instead of a local thread with the same key', () => {
  const key = 'environment:["studio","thread:Waiting:4:shared"]'

  const story = Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: directory('local', entry('Studio')),
    initialPreferences: preferences,
  })
    .loaded('workspace', { preview: false, threads: [waiting(4)] })
    .keepPending('projects')
    .keepPending('thread')
    .keepPending('recentThread')

  story
    .send(AppMessage.OpenedAlert({ key }))
    .emitted(AppEvents.RelayedAlert({ key, action: 'Open' }))
    .send(AppMessage.DismissedAlert({ key }))
    .emitted(AppEvents.RelayedAlert({ key, action: 'Dismiss' }))
    .expectNone()

  expect(story.model.selected).toBeNull()
})

const badges = (model: EnvironmentDirectory, own: ReadonlyArray<ThreadSummary>) =>
  Story.start(AppNoDeps, { selected: null, desktop: true, directory: model })
    .loaded('workspace', { preview: false, threads: own })
    .keepPending('projects')
    .subscriptions.filter((key) => key.startsWith('attention-'))

test('the app badge adds every environment, also equal thread IDs and one that is offline, never a removed one', () => {
  const offline = entry('Build', { state: 'Offline', stale: true, threads: [waiting(7)] })

  const online = entry('Studio', {
    threads: [waiting(4), threadSummary({ id: ThreadId.make('b') })],
  })

  const removed = entry('Gone', {
    state: 'Unavailable',
    reason: 'NotFound',
    threads: [waiting(8)],
  })

  expect([
    badges(directory('local', online, offline, removed), [waiting(2)]),
    badges(directory('local', online), []),
    badges(directory('local', entry('Studio')), []),
    badges(directory('gone', removed), [waiting(8)]),
  ]).toEqual([['attention-3'], ['attention-1'], ['attention-0'], ['attention-0']])
})

test('an environment that has not loaded keeps its last known count in the app badge', () => {
  const model = directory('studio', entry('Studio', { stale: true, threads: [waiting(4)] }))

  const story = Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: model,
  }).keepPending('workspace')

  expect(story.subscriptions).toContain('attention-1')
})

test('the app badge counts the questions of another environment without reading them again', () => {
  const threads = Array.from({ length: 200 }, (_, index) => ({
    ...waiting(index + 1),
    id: ThreadId.make(`question-${index}`),
  }))

  const busy = entry('Studio', { threads })
  const { attention } = environmentPreview(busy)
  let reads = 0

  for (const [index, row] of attention.entries()) {
    Object.defineProperty(attention, index, {
      get: () => {
        reads += 1

        return row
      },
    })
  }

  const story = Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: directory('local', busy),
  })
    .loaded('workspace', { preview: false, threads: [] })
    .keepPending('projects')

  expect(story.subscriptions).toContain('attention-200')

  story.send(AppMessage.ChangedWindowFocus({ focused: false }))

  expect(story.subscriptions).toContain('attention-200')
  expect(reads).toBe(0)
})

test('a change in Studio leaves the rows of Local unread, and a new question on Local still alerts', () => {
  let reads = 0

  const row = Object.defineProperty({ ...calm }, 'lastActivityAt', {
    enumerable: true,
    get: () => {
      reads += 1

      return calm.lastActivityAt
    },
  })

  const story = Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: directory('local', entry('Studio')),
    initialFocus: false,
    initialPreferences: preferences,
  })
    .loaded('workspace', { preview: false, threads: [row] })
    .keepPending('projects')
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.ObservedThreads())

  const statuses = () => story.subscriptions.filter((key) => key.startsWith('thread-statuses-'))
  const before = statuses()

  expect(story.subscriptions).toContain('attention-0')
  expect(before).toHaveLength(1)

  reads = 0

  story.send(moved(false, directory('local', entry('Studio', { threads: [waiting(4)] }))))

  expect(story.subscriptions).toContain('attention-1')
  expect(statuses()).toEqual(before)
  expect(reads).toBe(0)

  story.loaded('workspace', { preview: false, threads: [waiting(9)] })

  expect(statuses()).not.toEqual(before)
  expect(story.subscriptions).toContain('attention-2')

  story.send(AppMessage.ObservedThreads()).keepPending(AnnounceThread)

  expect(story.model.openAlerts.map(({ key }) => key)).toEqual(['thread:Waiting:9:shared'])
})
