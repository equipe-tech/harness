import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { CreateThread, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Component, Subscription } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { AppEvents } from './app-definition.ts'
import { threadDetail, threadSummary, userMessage } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { AnnounceSend } from './settings/announce-send.ts'
import {
  inputId,
  moved,
  preferences,
  studio,
  sendsKey,
  sendsOf,
} from './window-attention.test-utils.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import type { NewChatDraft } from './workspace/new-chat-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveNewChatDraft } from './workspace/saved-drafts.ts'

const request: CreateThread = {
  inputId,
  project: '/work/harness',
  text: 'Start the audit',
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  checkout: { _tag: 'NewWorktree', base: 'main' },
}

const draftOf = (submitted: CreateThread, changes: Partial<NewChatDraft> = {}): NewChatDraft => ({
  ...blankNewChatDraft,
  project: submitted.project,
  message: { text: submitted.text, mentions: [] },
  submitted,
  ...changes,
})

const startedAway = (submitted: CreateThread, changes: Partial<NewChatDraft> = {}) =>
  Story.start(AppNoDeps, {
    selected: null,
    desktop: true,
    directory: studio,
    parked: true,
    initialPreferences: preferences,
    initialNewChatDraft: draftOf(submitted, changes),
  })
    .loaded('workspace', { preview: false, threads: [] })
    .keepPending('projects')

const chat = (state: string) => [
  sendsKey([{ key: 'send:new-chat:original', state, title: null, target: { newChat: true } }]),
]

test('a remote start without a receipt stays unconfirmed, and a local draft alone is not a failure', () => {
  const remote = { ...request, remoteProject: { owner: 'team', name: 'harness' } }

  expect([sendsOf(startedAway(remote)), sendsOf(startedAway(request))]).toEqual([
    chat('Unconfirmed'),
    ['sends-[]'],
  ])
})

test('a new chat that fails in the background keeps its reason until the text changes', () => {
  const story = startedAway(request)
  const draft = story.model.newChatDraft

  story
    .send(AppMessage.SubmittedChat({ inputId }))
    .keepPending(SaveNewChatDraft)
    .send(AppMessage.FailedChatSubmission({ inputId, reason: 'BranchMissing' }))
    .send(AppMessage.ChangedNewChatDraft({ draft }))

  expect(sendsOf(story)).toEqual(chat('Failed'))

  story.send(
    AppMessage.ChangedNewChatDraft({
      draft: draft && { ...draft, message: { text: 'Another chat', mentions: [] } },
    }),
  )

  expect(sendsOf(story)).toEqual(['sends-[]'])
})

test.each([
  ['project', { project: '/work/other' }],
  ['branch', { base: 'release' }],
  ['model', { settings: { model: 'claude-opus-5-6', thinking: 'high', speed: 'standard' } }],
] as const)('a failed chat loses its reason once another %s is chosen', (_, choice) => {
  const story = startedAway(request)
  const draft = story.model.newChatDraft

  story
    .send(AppMessage.SubmittedChat({ inputId }))
    .keepPending(SaveNewChatDraft)
    .send(AppMessage.FailedChatSubmission({ inputId, reason: 'BranchMissing' }))
    .send(AppMessage.ChangedNewChatDraft({ draft }))
    .send(AppMessage.ChangedNewChatDraft({ draft: draft && { ...draft, ...choice } }))

  expect(sendsOf(story)).toEqual(['sends-[]'])
})

const remoteRequest: CreateThread = {
  ...request,
  remoteProject: { owner: 'team', name: 'harness' },
  background: true,
}

test('a restored remote start stays marked although its image chip was not saved', () => {
  const pictured = {
    ...remoteRequest,
    text: 'Start the audit [shot.png]',
    attachmentIds: [AttachmentId.make('a'.repeat(64))],
  }

  const story = startedAway(pictured, {
    message: { text: 'Start the audit', mentions: [] },
    restored: true,
  })

  expect(sendsOf(story)).toEqual(chat('Unconfirmed'))
})

const created = threadSummary({ id: ThreadId.make('created'), title: 'Start the audit' })

const first = (changes: Partial<ThreadDetail> = {}, input = 'original'): ThreadDetail => ({
  ...threadDetail(created),
  timeline: [{ ...userMessage(1, 'Start the audit'), inputId: InputId.make(input) }],
  ...changes,
})

const group = { id: 'release', name: 'Release' }

const opened = (start: CreateThread, detail: ThreadDetail) =>
  Story.start(AppNoDeps, {
    selected: created.id,
    desktop: true,
    directory: studio,
    initialPreferences: preferences,
    ...(start.group === undefined
      ? { initialNewChatDraft: draftOf(start) }
      : { initialGroupDrafts: [{ ...draftOf(start), group: start.group }] }),
  })
    .loaded('workspace', { preview: false, threads: [created] })
    .keepPending('projects')
    .loaded('thread', detail)

const confirmation = AppMessage.ConfirmedStart({ inputId, thread: created.id })

test.each([
  ['its first input', remoteRequest, first()],
  [
    'its reservation',
    remoteRequest,
    first({ timeline: [], startup: { request: remoteRequest, revision: 0 } }),
  ],
  ['its first input in the group', { ...remoteRequest, group: group.id }, first({ group })],
] as const)(
  'opening the chat that holds %s ends an unconfirmed start without a replay',
  (_, start, detail) => {
    const story = opened(start, detail)

    expect(sendsOf(story)).not.toEqual(['sends-[]'])

    story
      .subscription('started-original', confirmation)
      .resolve(SaveNewChatDraft, Component.noop)
      .send(AppMessage.PickedThread({ id: created.id }))
      .resolve(RememberThread, undefined)
      .expectNone()

    expect([sendsOf(story), story.model.newChatDraft, story.model.selected]).toEqual([
      ['sends-[]'],
      null,
      created.id,
    ])
  },
)

test.each([
  ['another input with the same text', remoteRequest, first({}, 'another')],
  ['the same input in another project', remoteRequest, first({ project: '/work/other' })],
  ['the same input outside the group', { ...remoteRequest, group: group.id }, first()],
  [
    'a later copy of the input',
    remoteRequest,
    first({ timeline: [userMessage(1, 'Other'), ...first().timeline] }),
  ],
  [
    'a reservation of another request',
    remoteRequest,
    first({ startup: { request: { ...remoteRequest, model: 'other' }, revision: 0 } }),
  ],
] as const)('%s does not confirm a start', (_, start, detail) => {
  const story = opened(start, detail)

  expect(story.subscriptions).not.toContain('started-original')

  story.send(confirmation).expectNone()

  expect(sendsOf(story)).not.toEqual(['sends-[]'])
})

test('a confirmation that arrives after an edit leaves the new draft alone', () => {
  const next = {
    ...draftOf(remoteRequest),
    message: { text: 'Another chat', mentions: [] },
    submitted: null,
  }

  const story = opened(remoteRequest, first())
    .send(AppMessage.ChangedNewChatDraft({ draft: next }))
    .send(confirmation)
    .expectNone()

  expect(story.model.newChatDraft).toEqual(next)
})

const chatKey = 'send:new-chat:original'
const chatRetirement = Subscription.keyOf(`retire-${chatKey}`)

const noticed = (start: CreateThread) => {
  const { group: scope, project } = start
  const draft = draftOf(start, scope === undefined ? {} : { group: scope })

  const failed = {
    key: chatKey,
    state: 'Unconfirmed' as const,
    title: null,
    target: { newChat: true as const, ...(scope !== undefined && { project, group: scope }) },
  }

  const story = Story.start(AppNoDeps, {
    selected: created.id,
    desktop: true,
    directory: studio,
    parked: true,
    initialPreferences: preferences,
    ...(scope === undefined ? { initialNewChatDraft: draft } : { initialGroupDrafts: [draft] }),
  })
    .loaded('workspace', { preview: false, threads: [created] })
    .keepPending('projects')
    .send(AppMessage.ObservedSends({ issues: [] }))
    .emitted(AppEvents.ReportedSends({ sends: [] }))
    .subscription(sendsKey([failed]), AppMessage.ObservedSends({ issues: [failed] }))
    .emitted(AppEvents.ReportedSends({ sends: [failed] }))
    .keepPending(AnnounceSend)
    .send(moved(false))
    .keepPending('thread')
    .keepPending('recentThread')

  return { story, draft, failed }
}

const groupedRequest = { ...remoteRequest, group: group.id }

const own = [null, null]
const inGroup = ['/work/harness', group.id]

test.each([
  ['a chat in another project', remoteRequest, { project: '/work/other' }, own],
  ['a chat in a group', remoteRequest, { project: '/work/harness', group: group.id }, own],
  ['a chat without the group', groupedRequest, { project: '/work/harness' }, inGroup],
  [
    'the same group of another project',
    groupedRequest,
    { project: '/work/other', group: group.id },
    inGroup,
  ],
] as const)(
  'opening %s keeps the notice of a start that it does not show',
  (_, start, place, shown) => {
    const { story, draft, failed } = noticed(start)

    story.send(AppMessage.StartedChat(place))

    expect(story.subscriptions).not.toContain(chatRetirement)

    story
      .send(AppMessage.OpenedAlert({ key: chatKey }))
      .emitted(AppEvents.ChoseEnvironment({ id: 'studio', ...failed.target }))
      .expectNone()

    const { newChat: _newChat, ...target } = failed.target

    story.send(AppMessage.StartedChat(target))

    const { chatProject, chatGroup, newChatDraft, groupDrafts } = story.model

    expect([chatProject, chatGroup]).toEqual(shown)

    expect([
      newChatDraft,
      ...Object.values(groupDrafts).map((entry) => entry.draft),
    ]).toContainEqual(draft)
  },
)

test.each([
  ['New chat', remoteRequest, {}],
  ['New chat in its project', remoteRequest, { project: '/work/harness' }],
  ['New chat in its group', groupedRequest, { project: '/work/harness', group: group.id }],
] as const)('%s shows the draft of the start and retires its notice', (_, start, place) => {
  const { story } = noticed(start)

  story.send(AppMessage.StartedChat(place))

  expect(story.subscriptions).toContain(chatRetirement)
})
