import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { DeleteBackgroundCommand } from './app-background.ts'
import {
  blankEditor,
  issued,
  threadDetail,
  threadScene,
  threadSummary,
} from './app-scene.test-utils.ts'
import { AppMessage, commandListFor } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { PromptFolds } from './workspace/components/UserMessage.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveShellLayout } from './workspace/shell-layout.ts'

const first = threadSummary({ id: ThreadId.make('thread-first'), title: 'Fix the composer' })
const second = threadSummary({ id: ThreadId.make('thread-second'), title: 'Draft release notes' })

const firstDetail = threadDetail(first)
const secondDetail = threadDetail(second)

const scene = threadScene({ threads: [first, second], preview: false })

const secondHeading = HtmlLocator.role('heading', { name: 'Draft release notes' })

const request = {
  _tag: 'ThreadRequest',
  sequence: 2,
  request: InputId.make('release'),
  target: second.id,
  text: 'Check the changelog',
  status: 'queued',
  sentAt: null,
} as const

const outgoing = HtmlLocator.role('button', { name: 'Request to Draft release notes' })
const openThread = HtmlLocator.role('link', { name: 'Open thread' })

test('shows running and waiting on the same outbound request without changing the idle recipient', () => {
  const status = Locator.inside(Locator.attr('data-entry', '2'), HtmlLocator.role('status'))

  scene({ ...firstDetail, timeline: [request] })
    .expect(status)
    .toHaveText('Queued')
    .loaded('thread', { ...firstDetail, timeline: [{ ...request, status: 'running' }] })
    .expect(status)
    .toHaveText('Running')
    .loaded('thread', { ...firstDetail, timeline: [{ ...request, status: 'waiting' }] })
    .expect(status)
    .toHaveText('Waiting')
    .givenChild(PromptFolds, first.id, { expanded: { 2: true } })
    .expect(openThread)
    .toHaveAttribute('href', '?thread=thread-second')
})

test('keeps a long steering prompt expanded when the agent reads it', () => {
  const prompt = {
    _tag: 'Message',
    role: 'User',
    inputId: InputId.make('steering'),
    text: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight',
    sentAt: null,
  } as const

  const showLess = HtmlLocator.role('button', { name: 'Show less' })

  scene({ ...firstDetail, timeline: [{ ...prompt, sequence: 3, queued: true }] })
    .givenChild(PromptFolds, first.id, { expanded: { steering: true } })
    .expect(showLess)
    .toExist()
    .loaded('thread', { ...firstDetail, timeline: [{ ...prompt, sequence: 5, joined: true }] })
    .expect(showLess)
    .toExist()
})

test('opens the linked recipient in the app and keeps request status independent of thread activity', () => {
  const closed = {
    ...request,
    sequence: 3,
    request: InputId.make('notes'),
    status: 'taken_over',
  } as const

  scene({
    ...firstDetail,
    timeline: [
      { _tag: 'Message', role: 'User', sequence: 1, sentAt: null, text: 'Prepare release' },
      request,
      closed,
      { _tag: 'Message', role: 'Assistant', final: true, sequence: 4, sentAt: null, text: 'Sent' },
    ],
  })
    .expect(Locator.inside(Locator.attr('data-entry', '2'), Locator.text('Queued')))
    .toExist()
    .expect(Locator.inside(Locator.attr('data-entry', '3'), Locator.text('Taken over')))
    .toExist()
    .expect(Locator.className('message-user'))
    .toHaveCount(1)
    .expect(outgoing)
    .toHaveCount(2)
    .expectMount(blankEditor)
    .givenChild(PromptFolds, first.id, { expanded: { 2: true } })
    .expect(openThread)
    .toHaveCount(1)
    .click(openThread)
    .expectExact(RememberThread.make({ id: second.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', secondDetail)
    .mounted(FollowLatestTurn)
    .expect(secondHeading)
    .toExist()
})

test('retains the outbound record but removes its link when the recipient becomes inaccessible', () => {
  scene({ ...firstDetail, timeline: [request] })
    .givenChild(PromptFolds, first.id, { expanded: { 2: true } })
    .expect(openThread)
    .toHaveAttribute('href', '?thread=thread-second')
    .loaded('workspace', { preview: false, threads: [first, { ...second, archivedAt: 50 }] })
    .expect(openThread)
    .toBeAbsent()
    .expect(Locator.text('Draft release notes (archived)'))
    .toExist()
    .loaded('workspace', { preview: false, threads: [first, { ...second, project: '/other' }] })
    .expect(openThread)
    .toBeAbsent()
    .loaded('workspace', { preview: false, threads: [first] })
    .expect(Locator.text('Unavailable thread'))
    .toExist()
    .expect(Locator.text('Check the changelog'))
    .toExist()
})

test('keeps the recipient title without a link while the workspace reconnects', () => {
  const threads = [first, second]

  scene({ ...firstDetail, timeline: [request] })
    .givenChild(PromptFolds, first.id, { expanded: { 2: true } })
    .loaded('workspace', { preview: false, threads, reconnecting: true })
    .expect(openThread)
    .toBeAbsent()
    .expect(outgoing)
    .toExist()
    .loaded('workspace', { preview: false, threads })
    .expect(openThread)
    .toExist()
})

test('opens a thread that a reply links and leaves an unlisted one as plain text', () => {
  const chip = HtmlLocator.role('link', { name: 'Release work' })

  scene({
    ...firstDetail,
    timeline: [
      {
        _tag: 'Message',
        role: 'Assistant',
        final: true,
        sequence: 1,
        sentAt: null,
        text: '[Release work](thread://thread-second) and [Old work](thread://thread-gone)',
      },
    ],
  })
    .expect(chip)
    .toHaveAttribute('title', 'Draft release notes · Idle')
    .expect(HtmlLocator.role('link', { name: 'Old work' }))
    .toBeAbsent()
    .expect(Locator.text('Old work'))
    .toExist()
    .expectMount(blankEditor)
    .click(chip)
    .expectExact(RememberThread.make({ id: second.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', secondDetail)
    .mounted(FollowLatestTurn)
    .expect(secondHeading)
    .toExist()
})

test('shows the status and answer of a returned result instead of its stored record', () => {
  const result = HtmlLocator.role('button', { name: 'Result from Draft release notes' })

  scene({
    ...firstDetail,
    timeline: [
      { _tag: 'Message', role: 'User', sequence: 1, sentAt: null, text: 'Prepare release' },
      {
        _tag: 'Message',
        role: 'Agent',
        sequence: 2,
        sentAt: null,
        origin: { thread: second.id, request: request.request, kind: 'Outcome' },
        text: '{"thread":"thread-second","request":"release","status":"failed","answer":"No tag."}',
      },
    ],
  })
    .expect(result)
    .toHaveText('Draft release notesNo tag.')
    .expect(Locator.inside(Locator.attr('data-entry', '2'), HtmlLocator.role('status')))
    .toHaveText('Failed')
})

test('shows a result without an answer as status only and keeps it queued until accepted', () => {
  const result = {
    _tag: 'Message',
    role: 'Agent',
    sequence: 1,
    sentAt: null,
    origin: { thread: second.id, request: request.request, kind: 'Outcome' },
    text: '{"thread":"thread-second","request":"release","status":"completed"}',
  } as const

  const row = Locator.attr('data-entry', '1')
  const status = Locator.inside(row, HtmlLocator.role('status'))

  scene({ ...firstDetail, timeline: [{ ...result, queued: true }] })
    .expect(status)
    .toHaveCount(2)
    .expect(Locator.inside(row, Locator.text('Queued')))
    .toExist()
    .loaded('thread', { ...firstDetail, timeline: [result] })
    .expect(status)
    .toHaveText('Completed')
    .expect(row)
    .toHaveText('Draft release notesCompletedOpen thread')
    .expect(HtmlLocator.role('button', { name: 'Copy message' }))
    .toBeAbsent()
})

test('updates the chip of an unchanged streaming reply when its thread starts', () => {
  const chip = Locator.inside(
    Locator.attr('aria-busy', 'true'),
    HtmlLocator.role('link', { name: 'Release work' }),
  )

  scene({
    ...firstDetail,
    status: 'Running',
    streaming: '[Release work](thread://thread-second)',
  })
    .expect(chip)
    .toHaveAttribute('title', 'Draft release notes · Idle')
    .loaded('workspace', { preview: false, threads: [first, { ...second, status: 'Running' }] })
    .expect(chip)
    .toHaveAttribute('title', 'Draft release notes · Running')
    .expect(chip)
    .toHaveAttribute('href', '?thread=thread-second')
})

test('resolves every form of thread link and keeps image syntax inside the project', () => {
  const replies = [
    '[Notes](?thread=thread-second#notes)',
    '[View](?view=1&thread=thread-second)',
    '![Shot](thread://thread-second)',
    '![Hidden](thread://thread-gone)',
  ]

  scene({
    ...firstDetail,
    timeline: replies.map((text, index) => ({
      _tag: 'Message',
      role: 'Assistant',
      sequence: index + 1,
      sentAt: null,
      text,
    })),
  })
    .expect(
      Locator.and(Locator.className('thread-chip'), Locator.attr('href', '?thread=thread-second')),
    )
    .toHaveCount(3)
    .expect(HtmlLocator.role('link', { name: 'Hidden' }))
    .toBeAbsent()
    .expect(Locator.text('Hidden'))
    .toExist()
})

test('steps to the next and previous sidebar thread with Alt and the arrow keys while typing', () => {
  scene(firstDetail)
    .expectMount(blankEditor)
    .fireDocument('keydown', { key: 'ArrowDown', alt: true, editable: true })
    .expectExact(RememberThread.make({ id: second.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', secondDetail)
    .mounted(FollowLatestTurn)
    .expectMount(blankEditor)
    .expect(secondHeading)
    .toExist()
    .fireDocument('keydown', { key: 'ArrowDown', alt: true })
    .expect(secondHeading)
    .toExist()
    .fireDocument('keydown', { key: 'ArrowUp', alt: true })
    .expectExact(RememberThread.make({ id: first.id }))
})

test('shows each grouped pin once and steps past a collapsed group with Alt+Up', () => {
  const release = { ...second, group: { id: 'docs', name: 'Docs' }, pinnedAt: 10 }

  const review = {
    ...second,
    id: ThreadId.make('thread-review'),
    title: 'Review changes',
    group: { id: 'api', name: 'API' },
    pinnedAt: 20,
  }

  const threads = [first, review, release]

  const view = threadScene({ threads, preview: false })(firstDetail)
    .expectMount(blankEditor)
    .expectMount(sidebarDrag(threads, null, AppMessage.DroppedThreads))

  const title = Locator.inside(Locator.className('thread-row'), Locator.className('thread-title'))
  const titles = () => view.all(title).map((row) => Locator.textOf(row))

  expect(titles()).toEqual([
    'Review changes · API',
    'Draft release notes · Docs',
    'Fix the composer',
  ])

  view
    .click(HtmlLocator.role('button', { name: /^Docs.*1 pinned above/ }))
    .resolve(SaveShellLayout, Component.noop)
    .expect(HtmlLocator.role('button', { name: /^Docs/ }))
    .toHaveAttribute('aria-expanded', 'false')

  expect(titles()).toEqual(['Review changes · API', 'Fix the composer'])

  view
    .fireDocument('keydown', { key: 'ArrowUp', alt: true })
    .expectExact(RememberThread.make({ id: review.id }))
})

test('enables dragging only in a project with another place for the thread and submits the observed membership', () => {
  const other = { ...first, id: ThreadId.make('other'), project: '/other' }
  const threads = [first, { ...second, group: { id: 'docs', name: 'Docs' } }, other]
  const source = Locator.attr('data-drag-thread', first.id)
  const drag = sidebarDrag(threads, null, AppMessage.DroppedThreads)

  threadScene({ preview: false, threads: [first, other] })(firstDetail)
    .expectMount(blankEditor)
    .expect(source)
    .toBeAbsent()
    .loaded('workspace', { preview: false, threads })
    .expectMount(drag)
    .expect(source)
    .toHaveAttribute('draggable', 'true')
    .expect(Locator.attr('data-drag-thread', other.id))
    .toBeAbsent()
    .mounted(drag, {
      project: '/work/harness',
      group: 'docs',
      expectedMemberships: [{ thread: first.id, group: null }],
    })
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            action: 'add',
            project: '/work/harness',
            group: 'docs',
            threads: [first.id],
            expectedMemberships: [{ thread: first.id, group: null }],
          },
        }),
      ),
    )
})

test('steps through Activity with the live status of the open thread', () => {
  const done: ThreadSummary = {
    ...second,
    id: ThreadId.make('thread-done'),
    title: 'Ship it',
    status: 'Done',
  }

  const later: ThreadSummary = { ...second, id: ThreadId.make('thread-later'), title: 'Tidy up' }

  threadScene({ threads: [first, done, later], preview: false })({
    ...firstDetail,
    status: 'Waiting',
  })
    .expectMount(blankEditor)
    .childEmit(Menu, 'sidebar-view-menu', MenuEvents.Picked({ value: 'Activity' }))
    .fireDocument('keydown', { key: 'ArrowDown', alt: true })
    .expectExact(RememberThread.make({ id: done.id }))
})

test('steps from the ends of the visible list while the Inbox covers a thread in a closed shelf', () => {
  const filed: ThreadSummary = {
    ...first,
    id: ThreadId.make('thread-filed'),
    lifecycle: { state: 'Completed', revision: 'done', at: 1 },
  }

  const covered = () =>
    Story.start(AppNoDeps, { selected: filed.id })
      .loaded('workspace', { threads: [filed, first, second], preview: false })
      .loaded('thread', threadDetail(filed))
      .send(AppMessage.OpenedInbox())

  covered()
    .send(AppMessage.SteppedThread({ step: 'Next' }))
    .expectExact(RememberThread.make({ id: ThreadId.make('thread-first') }))

  covered()
    .send(AppMessage.SteppedThread({ step: 'Previous' }))
    .expectExact(RememberThread.make({ id: ThreadId.make('thread-second') }))
})

test('steps from the ends of the list, not from the visible thread that the Inbox covers', () => {
  const third = { ...second, id: ThreadId.make('thread-third'), title: 'Tidy up' }

  const covered = () =>
    Story.start(AppNoDeps, { selected: second.id })
      .loaded('workspace', { threads: [first, second, third], preview: false })
      .loaded('thread', secondDetail)
      .send(AppMessage.OpenedInbox())

  covered()
    .send(AppMessage.SteppedThread({ step: 'Next' }))
    .expectExact(RememberThread.make({ id: ThreadId.make('thread-first') }))

  covered()
    .send(AppMessage.SteppedThread({ step: 'Previous' }))
    .expectExact(RememberThread.make({ id: ThreadId.make('thread-third') }))
})

test('ignores the thread step keys while the deletion dialog is open', () => {
  scene(firstDetail)
    .expectMount(blankEditor)
    .childEmit(
      Menu,
      'thread-options',
      MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null }),
    )
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'delete' }))
    .expectExact(issued(GetThreadDeletion.make({ id: first.id })))
    .keepPending(GetThreadDeletion)
    .fireDocument('keydown', { key: 'ArrowDown', alt: true })
    .expectIgnored()
})

test('opens the thread of a history entry without adding another entry', () => {
  const story = Story.start(AppNoDeps, { selected: first.id }).keepPending('workspace')

  story.send(AppMessage.StartedChat({}))

  story.send(AppMessage.RestoredThreadFromHistory({ id: second.id }))

  expect(story.pending).toEqual([])
  expect([story.model.selected, story.model.composing]).toEqual([second.id, false])

  story.send(AppMessage.RestoredThreadFromHistory({ id: null }))

  expect(story.pending).toEqual([])
  expect(story.model.selected).toBeNull()
})

const listedStory = (selected: ThreadId) =>
  Story.start(AppNoDeps, { selected })
    .loaded('workspace', { threads: [first, second], preview: false })
    .loaded('recentThread', null)
    .keepPending('thread')

test('rejects a stale timeline link after archive or a change of the sending thread', () => {
  const pick = AppMessage.PickedThread({ from: first.id, id: second.id })

  listedStory(first.id)
    .loaded('workspace', { preview: false, threads: [first, { ...second, archivedAt: 20 }] })
    .send(pick)
    .expectNone()

  listedStory(second.id).send(pick).expectNone()
})

test('keeps command deletions and late failures with their thread across navigation', () => {
  const target = { id: 17, startedAt: 42 }
  const build = { ...target, name: 'Build', completion: 'silent', status: 'running' } as const

  const listed = (id: ThreadId) =>
    AppMessage.ReceivedCommands({ id, commands: [build], failed: false })

  const remove = (id: ThreadId) => AppMessage.RequestedCommandDeletion({ id, target })

  const request = (id: ThreadId) =>
    issued(DeleteBackgroundCommand.make({ id, commandId: target.id, startedAt: target.startedAt }))

  const story = listedStory(first.id)
    .send(listed(first.id))
    .send(remove(first.id))
    .keepPending(DeleteBackgroundCommand)

  const visit = (id: ThreadId) =>
    story
      .send(AppMessage.RestoredThreadFromHistory({ id }))
      .loaded('recentThread', null)
      .keepPending('thread')
      .send(listed(id))

  visit(second.id)

  visit(first.id)
    .send(AppMessage.ReceivedCommands({ id: first.id, commands: [], failed: true }))
    .send(AppMessage.RetriedCommands())
    .send(listed(first.id))
    .send(remove(first.id))
    .expectExact(request(first.id))

  visit(second.id)
    .send(remove(second.id))
    .expectExact(request(first.id), request(second.id))
    .keepPending(request(second.id))
    .fail(request(first.id), new WorkspaceError({ reason: 'Unavailable' }))

  visit(first.id)

  expect(commandListFor(story.model, first.id)?.removals).toMatchObject([{ state: 'Failed' }])

  story
    .send(remove(first.id))
    .expectExact(request(second.id), request(first.id))
    .keepPending(request(first.id))
    .send(AppMessage.ReceivedCommands({ id: first.id, commands: [], failed: false }))
    .fail(request(first.id), new WorkspaceError({ reason: 'Unavailable' }))

  expect(commandListFor(story.model, first.id)?.removals).toEqual([])

  visit(second.id).send(remove(second.id)).expectExact(request(second.id))
})

test('a late creation receipt cannot replace a newer New chat submission', () => {
  const inputId = InputId.make('earlier')

  const story = listedStory(first.id)
    .send(AppMessage.StartedChat({}))
    .send(AppMessage.SubmittedChat({ inputId }))
    .send(AppMessage.StartedChat({}))
    .send(AppMessage.SubmittedChat({ inputId: InputId.make('latest') }))
    .send(
      AppMessage.CreatedThread({
        id: ThreadId.make('late'),
        pending: { inputId, text: 'First request' },
      }),
    )
    .expectNone()

  expect(story.model).toMatchObject({ composing: true, creating: 'latest', created: null })
})

test('opens an unlisted created thread again from Forward', () => {
  const created = ThreadId.make('thread-created')
  const story = listedStory(first.id)

  story
    .send(AppMessage.SubmittedChat({ inputId: InputId.make('first') }))
    .send(
      AppMessage.CreatedThread({
        id: created,
        pending: { inputId: InputId.make('first'), text: 'Hello' },
      }),
    )
    .keepPending('thread')

  story.resolve(RememberThread, undefined)

  story
    .send(AppMessage.RestoredThreadFromHistory({ id: first.id }))
    .loaded('recentThread', null)
    .keepPending('thread')

  story.send(AppMessage.RestoredThreadFromHistory({ id: created })).keepPending('thread')

  expect([story.model.selected, story.model.created]).toEqual([created, created])
})

test('opens an imported thread before the sidebar lists it', () => {
  const imported = ThreadId.make('thread-imported')

  const story = listedStory(first.id)
    .send(AppMessage.PickedProjectSource({ source: 'ImportSession' }))
    .send(AppMessage.ImportedThread({ id: imported }))
    .keepPending('thread')

  expect(story.model).toMatchObject({
    projectSource: null,
    selected: imported,
    created: imported,
    composing: false,
  })
})

test('opens the workspace default for a history entry without a listed thread', () => {
  const story = listedStory(second.id)

  story
    .send(AppMessage.RestoredThreadFromHistory({ id: ThreadId.make('thread-deleted') }))
    .loaded('recentThread', null)
    .keepPending('thread')

  const deleted = story.model.selected

  story.send(AppMessage.RestoredThreadFromHistory({ id: null }))

  expect([deleted, story.model.selected]).toEqual([first.id, first.id])
})
