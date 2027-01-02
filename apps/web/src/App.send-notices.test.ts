import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component, Subscription } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { AppEvents } from './app-definition.ts'
import { threadDetail, threadSummary, userMessage } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { AnnounceSend } from './settings/announce-send.ts'
import {
  calm,
  directory,
  entry,
  id,
  inputId,
  moved,
  preferences,
  studio,
  sendsKey,
  sendsOf,
} from './window-attention.test-utils.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const unavailable = new WorkspaceError({ reason: 'Unavailable' })
const parent = threadDetail(calm)
const sendKey = 'send:shared:original'

const unconfirmed = {
  key: sendKey,
  state: 'Unconfirmed',
  title: 'Import customers',
  target: { thread: id },
} as const

const retirement = Subscription.keyOf(`retire-${sendKey}`)

type Studio = ReturnType<typeof openStudio>

const openStudio = (initialPreferences = preferences) =>
  Story.start(AppNoDeps, {
    selected: id,
    desktop: true,
    directory: studio,
    initialPreferences,
  })
    .loaded('workspace', { threads: [parent], preview: false })
    .keepPending('projects')
    .loaded('thread', parent)
    .send(AppMessage.ObservedSends({ issues: [] }))
    .emitted(AppEvents.ReportedSends({ sends: [] }))
    .send(AppMessage.PickedThread({ id }))
    .resolve(RememberThread, undefined)
    .send(AppMessage.EditedDraft({ id, message: { text: 'Ship it', mentions: [] }, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: inputId }))
    .resolve(SaveDraft, Component.noop)
    .keepPending(SendThreadInput)

const observe = (story: Studio, issues: ReadonlyArray<typeof unconfirmed>) =>
  story
    .subscription(sendsKey(issues), AppMessage.ObservedSends({ issues }))
    .emitted(AppEvents.ReportedSends({ sends: issues }))

test('a reply that loses its receipt in the background is announced once and never sent again', () => {
  const story = openStudio().send(moved(true)).fail(SendThreadInput, unavailable)

  observe(story, [unconfirmed]).keepPending(AnnounceSend)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    {
      key: sendKey,
      channel: 'Toast',
      environment: 'Studio',
      tag: '["studio","send:shared:original"]',
    },
  ])

  story.send(moved(false)).send(moved(true))

  observe(story, [unconfirmed]).expectExact(AnnounceSend)

  expect(story.model.drafts[id]).toMatchObject({
    message: { text: 'Ship it' },
    outbox: 'Manual',
    sending: false,
  })
})

const answered = (input: string) => ({
  ...parent,
  sequence: 2,
  timeline: [{ ...userMessage(1, 'Ship it'), inputId: InputId.make(input) }],
})

test('the echo of the same input retires the notice, and an old action then opens nothing', () => {
  const story = openStudio().send(moved(true)).fail(SendThreadInput, unavailable)

  observe(story, [unconfirmed]).keepPending(AnnounceSend)

  story.loaded('thread', answered('another'))

  expect(story.subscriptions).not.toContain(retirement)

  story
    .loaded('thread', answered('original'))
    .subscription('echo-shared-original', AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)

  expect(story.subscriptions).toContain(retirement)

  story
    .send(AppMessage.OpenedAlert({ key: sendKey }))
    .send(AppMessage.ChangedVisibility({ visible: true }))
    .expectNone()

  expect(story.model.sendAlerts).toEqual([])
})

test('opening the notice returns to the thread that holds the draft without sending', () => {
  const story = openStudio().send(moved(true)).fail(SendThreadInput, unavailable)

  observe(story, [unconfirmed])
    .resolve(AnnounceSend, true)
    .emitted(AppEvents.ChoseEnvironment({ id: 'studio', thread: id }))
    .expectNone()
})

test('a failure that the user saw in front marks the environment later without an alert', () => {
  const story = openStudio().fail(SendThreadInput, new WorkspaceError({ reason: 'Busy' }))
  const failed = { ...unconfirmed, state: 'Failed' } as const

  story
    .resolve(SaveDraft, Component.noop)
    .subscription(sendsKey([failed]), AppMessage.ObservedSends({ issues: [failed] }))
    .emitted(AppEvents.ReportedSends({ sends: [failed] }))
    .send(moved(true))
    .subscription(sendsKey([failed]), AppMessage.ObservedSends({ issues: [failed] }))
    .emitted(AppEvents.ReportedSends({ sends: [failed] }))
    .expectNone()
})

test('turning toasts off retires a send notice but keeps the environment marked', () => {
  const story = openStudio().send(moved(true)).fail(SendThreadInput, unavailable)

  observe(story, [unconfirmed])
    .keepPending(AnnounceSend)
    .send(
      AppMessage.ReceivedWindowSettings({
        preferences: { ...preferences, inAppNotifications: false },
        backgroundImage: null,
        pendingPreferenceSaves: 0,
        pendingAttentionSaves: 0,
        preferencesSaved: true,
      }),
    )
    .subscription(retirement, AppMessage.DismissedAlert({ key: sendKey }))

  expect(story.interrupted.map(({ args }) => args)).toMatchObject([{ key: sendKey }])
  expect(story.model.sends).toEqual([unconfirmed])
})

const edit = (text: string) =>
  AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null })

test('an accepted reply whose echo is late is not a missing receipt, also beside a newer draft', () => {
  const story = openStudio()
    .send(AppMessage.AcceptedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .send(edit('Then document it'))
    .send(moved(true))
    .send(AppMessage.DelayedDraftEcho({ id, inputId }))

  expect(story.model.drafts[id]?.awaitingEcho?.retry?.status).toBe('Ready')
  expect(sendsOf(story)).toEqual(['sends-[]'])

  story
    .send(AppMessage.OpenedAlert({ key: sendKey }))
    .send(AppMessage.ChangedVisibility({ visible: true }))

  expect(story.model.drafts[id]?.message.text).toBe('Then document it')
})

const submission = { id, inputId, text: 'Ship it' }

const restoredStudio = (marks: { readonly queued?: true; readonly pending?: true }) =>
  Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: studio,
    parked: true,
    initialDrafts: [
      {
        thread: id,
        message: { text: marks.queued ? '' : 'Ship it', mentions: [] },
        submitted: submission,
        ...marks,
      },
    ],
  }).loaded('workspace', { preview: false, threads: [calm] })

test('a restart marks a reply without a receipt, never one that the node accepted', () => {
  expect([
    sendsOf(restoredStudio({ queued: true })),
    sendsOf(restoredStudio({ pending: true })),
  ]).toEqual([['sends-[]'], [sendsKey([unconfirmed])]])
})

test('a send notice opens nothing once its node was removed', () => {
  const story = openStudio().send(moved(true)).fail(SendThreadInput, unavailable)
  const removed = entry('Studio', { state: 'Unavailable', reason: 'NotFound' })

  observe(story, [unconfirmed])
    .keepPending(AnnounceSend)
    .send(moved(true, directory('studio', removed)))

  expect(story.subscriptions).toContain(retirement)

  story
    .send(AppMessage.OpenedAlert({ key: sendKey }))
    .send(AppMessage.ChangedVisibility({ visible: true }))

  expect(story.model.drafts[id]?.message.text).toBe('Ship it')
})

const sounding = {
  ...preferences,
  inAppNotifications: false,
  systemNotifications: false,
  completionSound: 'Ping',
} as const

const ended = [
  { state: 'Revalidate', reason: 'Pairing', stale: true },
  { state: 'Unavailable', reason: 'NotFound', stale: true },
] as const

test.each([
  ['a sound', sounding],
  ['a toast', preferences],
] as const)('a reply that fails once its environment was lost starts no %s', (_, chosen) => {
  for (const lost of ended) {
    const story = openStudio(chosen)
      .send(moved(true, directory('studio', entry('Studio', lost))))
      .fail(SendThreadInput, unavailable)

    observe(story, [unconfirmed]).expectNone()

    expect([story.model.sendAlerts, story.model.sends]).toEqual([[], [unconfirmed]])
    expect(story.model.drafts[id]?.message.text).toBe('Ship it')
  }
})

test('a reply that fails after a plain network drop still sounds', () => {
  const offline = entry('Studio', { state: 'Offline', reason: 'Connection', stale: true })

  const story = openStudio(sounding)
    .send(moved(true, directory('studio', offline)))
    .fail(SendThreadInput, unavailable)

  observe(story, [unconfirmed]).keepPending(AnnounceSend)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { key: sendKey, channel: 'Sound', sound: 'Ping' },
  ])
})

const beside = threadSummary({ id: ThreadId.make('beside'), title: 'Release notes' })

const localAlone = () => {
  const local = directory('local', entry('Studio'))

  const story = Story.start(AppNoDeps, {
    selected: id,
    desktop: true,
    directory: local,
    initialPreferences: preferences,
  })
    .loaded('workspace', { threads: [parent, beside], preview: false })
    .keepPending('projects')
    .loaded('thread', parent)
    .send(AppMessage.ObservedSends({ issues: [] }))
    .emitted(AppEvents.ReportedSends({ sends: [] }))
    .send(edit('Ship it'))
    .send(AppMessage.SubmittedDraft({ id, newInputId: inputId }))
    .resolve(SaveDraft, Component.noop)
    .keepPending(SendThreadInput)
    .send(AppMessage.PickedThread({ id: beside.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(beside))
    .send(moved(true, local))
    .keepPending('parkedReplies')
    .fail(SendThreadInput, unavailable)

  return observe(story, [unconfirmed])
    .keepPending(AnnounceSend)
    .send(AppMessage.ReceivedEnvironments({ directory: null, parked: false, focused: true }))
    .loaded('thread', threadDetail(beside))
}

test('a send notice of Local still opens its draft after the last node was removed', () => {
  const story = localAlone()

  expect(story.subscriptions).not.toContain(retirement)

  story
    .send(AppMessage.OpenedAlert({ key: sendKey }))
    .emitted(AppEvents.ChoseEnvironment({ id: 'local', thread: id }))
    .expectNone()

  expect([story.model.sendAlerts, story.model.drafts[id]?.message.text]).toEqual([[], 'Ship it'])
})

test('the echo of a Local reply retires its notice after the last node was removed', () => {
  const story = localAlone()
    .send(AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)

  expect(story.subscriptions).toContain(retirement)
})

const listed = Array.from({ length: 50 }, (_, index) => ThreadId.make(`row-${index}`))

const editReads = (drafts: 'None' | 'Plain' | 'Sent') => {
  let reads = 0

  const threads = listed.map((thread): ThreadSummary =>
    Object.defineProperty(threadSummary({ id: thread }), 'id', {
      enumerable: true,
      get: () => {
        reads += 1

        return thread
      },
    }),
  )

  const story = Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: studio,
    parked: true,
    initialDrafts: (drafts === 'None' ? [] : listed).map((thread) => ({
      thread,
      message: { text: 'Note', mentions: [] },
      ...(drafts === 'Sent' && {
        submitted: { id: thread, inputId, text: 'Note' },
        pending: true as const,
      }),
    })),
  })
    .loaded('workspace', { preview: false, threads })
    .keepPending('projects')

  const marked = sendsOf(story).join('').split('Unconfirmed').length - 1

  reads = 0

  story.send(edit('Ship it')).send(edit('Ship it now'))

  expect(sendsOf(story)).toHaveLength(1)

  return { marked, reads }
}

test('an edit beside many drafts reads the thread list no more than one without drafts', () => {
  const none = editReads('None')
  const plain = editReads('Plain')
  const sent = editReads('Sent')

  expect([none.marked, plain.marked, sent.marked]).toEqual([0, 0, 50])
  expect(plain.reads).toBe(none.reads)
  expect(sent.reads).toBe(none.reads)
})
