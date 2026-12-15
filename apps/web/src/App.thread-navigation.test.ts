import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { DeleteBackgroundCommand } from './app-background.ts'
import { issued, threadScene } from './app-scene.test-utils.ts'
import { AppMessage, commandListFor } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { paintBackdrop } from './settings/components/Backdrop.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

const first: ThreadSummary = {
  id: ThreadId.make('thread-first'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const second: ThreadSummary = {
  ...first,
  id: ThreadId.make('thread-second'),
  title: 'Draft release notes',
}

const settled = {
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const firstDetail: ThreadDetail = { ...first, ...settled }
const secondDetail: ThreadDetail = { ...second, ...settled }

const scene = threadScene({ threads: [first, second], preview: false })

const secondHeading = HtmlLocator.role('heading', { name: 'Draft release notes' })

test('keeps the same running backdrop across threads and New chat', () => {
  const image = new Blob(['saved'], { type: 'image/jpeg' })
  const background = { ...defaultPreferences.background, effect: 'Dither' as const }

  HtmlScene.start(AppNoDeps, {
    selected: first.id,
    initialPreferences: { ...defaultPreferences, background },
    initialBackground: image,
  })
    .mounted(RailWidth)
    .expectMount(paintBackdrop(background, image))
    .loaded('workspace', { threads: [first, second], preview: false })
    .loaded('thread', firstDetail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: second.title }))
    .resolve(RememberThread, undefined)
    .loaded('thread', secondDetail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(secondHeading)
    .toExist()
    .click(HtmlLocator.role('button', { name: 'New chat' }))
    .expect(HtmlLocator.role('heading', { name: 'New chat' }))
    .toExist()
    .click(HtmlLocator.role('button', { name: first.title }))
    .resolve(RememberThread, undefined)
    .expectMount(paintBackdrop(background, image))
})

test('steps to the next and previous sidebar thread with Alt and the arrow keys while typing', () => {
  scene(firstDetail)
    .expectMount(blankEditor)
    .fireDocument('keydown', { key: 'ArrowDown', alt: true, editable: true })
    .expectExact(RememberThread.make({ id: second.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', secondDetail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(secondHeading)
    .toExist()
    .fireDocument('keydown', { key: 'ArrowDown', alt: true })
    .expect(secondHeading)
    .toExist()
    .fireDocument('keydown', { key: 'ArrowUp', alt: true })
    .expectExact(RememberThread.make({ id: first.id }))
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
    .click(HtmlLocator.role('button', { name: /^Activity/ }))
    .fireDocument('keydown', { key: 'ArrowDown', alt: true })
    .expectExact(RememberThread.make({ id: done.id }))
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

test('replaces the history entry when the picked thread is already shown', () => {
  scene(firstDetail)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: first.title }))
    .expectExact(RememberThread.make({ id: first.id, replace: true }))
    .resolve(RememberThread, undefined)
    .click(HtmlLocator.role('button', { name: second.title }))
    .expectExact(RememberThread.make({ id: second.id }))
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
