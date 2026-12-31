import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { blankEditor, threadDetail, threadScene, threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { otherThread, parentId, parentThread } from './side-chats.test-utils.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { DeleteThread, GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveDraft, SaveNewChatDraft } from './workspace/saved-drafts.ts'
import { newSideStart } from './workspace/side-start.ts'

const captain = threadSummary({
  id: ThreadId.make('captain'),
  title: 'Plan the release',
  captain: 'Appointed',
})

const plain = threadSummary({ id: ThreadId.make('plain'), title: 'Fix the parser' })
const run = { _tag: 'Run', runId: RunId.make('run'), state: 'Running' } as const
const hasWork = new WorkspaceError({ reason: 'CaptainHasWork' })

const scene = (selected: ThreadSummary) =>
  threadScene({ threads: [captain, plain], preview: false })(threadDetail(selected)).expectMount(
    blankEditor,
  )

const archiveIn = (title: string) =>
  Locator.inside(
    HtmlLocator.role('alertdialog', { name: title }),
    HtmlLocator.role('button', { name: 'Archive thread' }),
  )

test('a refused archive of a captain lists its open work and archives once nothing is open', () => {
  scene(plain)
    .click(HtmlLocator.role('button', { name: 'Archive Plan the release' }))
    .fail(ArchiveThread, hasWork)
    .resolve(RememberThread, undefined)
    .expectMount(sidebarDrag([captain, plain], null, AppMessage.DroppedThreads))
    .loaded('thread', threadDetail(captain))
    .mounted(FollowLatestTurn)
    .expectMount(blankEditor)
    .loaded('captainWork', [run])
    .expect(archiveIn('This captain has open work'))
    .toBeDisabled()
    .loaded('captainWork', [])
    .click(archiveIn('Archive this thread?'))
    .expectExact(ArchiveThread, RememberThread)
})

const refusedArchive = () =>
  scene(plain)
    .click(HtmlLocator.role('button', { name: 'Archive Plan the release' }))
    .fail(ArchiveThread, hasWork)
    .resolve(RememberThread, undefined)
    .expectMount(sidebarDrag([captain, plain], null, AppMessage.DroppedThreads))
    .loaded('thread', threadDetail(captain))
    .mounted(FollowLatestTurn)
    .expectMount(blankEditor)

test('a failed read keeps known work in the way of the archive and lets an unknown state try', () => {
  const archive = HtmlLocator.role('button', { name: 'Archive thread' })
  const unavailable = new WorkspaceError({ reason: 'Unavailable' })

  refusedArchive()
    .loaded('captainWork', [run])
    .loaded('workspace', {
      threads: [{ ...captain, status: 'Running' }, plain],
      preview: false,
    })
    .loadFailed('captainWork', unavailable)
    .expect(archive)
    .toBeDisabled()

  refusedArchive().loadFailed('captainWork', unavailable).expect(archive).toBeDisabled(false)
})

test('nothing keeps saying that the captain has open work after the work or the role ended', () => {
  const claim = Locator.text(/captain has open work/iu)

  refusedArchive()
    .loaded('captainWork', [run])
    .expect(claim)
    .toHaveCount(1)
    .loaded('captainWork', [])
    .expect(claim)
    .toBeAbsent()

  refusedArchive()
    .loaded('captainWork', [run])
    .loaded('workspace', { threads: [{ ...captain, captain: 'Former' }, plain], preview: false })
    .expect(claim)
    .toBeAbsent()
    .expect(HtmlLocator.role('button', { name: 'Archive thread' }))
    .toBeDisabled(false)
})

test('a refused deletion of a captain can be sent again once nothing is open', () => {
  const story = Story.start(AppNoDeps, { selected: plain.id })
    .loaded('workspace', { threads: [captain, plain], preview: false })
    .loaded('thread', threadDetail(plain))
    .send(AppMessage.RequestedDelete({ id: captain.id }))
    .resolve(GetThreadDeletion, { revision: 'reviewed', workers: 0, worktree: null })
    .send(AppMessage.ConfirmedDelete())
    .fail(DeleteThread, hasWork)
    .loaded('captainWork', [run])
    .loaded('captainWork', [])
    .send(AppMessage.ConfirmedDelete())
    .expectExact(DeleteThread)

  expect(story.model.captainArchive).toBeNull()
})

test('shows the role in the thread header, also after another captain replaced it', () => {
  const header = Locator.className('captain-label')

  scene(captain).expect(header).toHaveText('Captain')

  threadScene({ threads: [{ ...captain, captain: 'Former' }], preview: false })(
    threadDetail({ ...captain, captain: 'Former' }),
  )
    .expectMount(blankEditor)
    .expect(header)
    .toHaveText('Former captain')

  scene(plain).expect(header).toBeAbsent()
})

test('opens a captain chat for the project and keeps the text of the draft', () => {
  const story = Story.start(AppNoDeps, { selected: plain.id })
    .loaded('workspace', { threads: [plain], preview: false })
    .loaded('thread', threadDetail(plain))
    .send(
      AppMessage.ChangedNewChatDraft({
        draft: { ...blankNewChatDraft, project: '/other', message: { text: 'Plan', mentions: [] } },
      }),
    )
    .send(AppMessage.OpenedCaptainChat({ project: plain.project }))

  expect(story.model).toMatchObject({
    composing: true,
    chatProject: plain.project,
    newChatDraft: { captain: {}, project: plain.project, message: { text: 'Plan' } },
  })
})

test('opening the captain chat binds it to the captain that it shows', () => {
  const story = Story.start(AppNoDeps, { selected: plain.id })
    .loaded('workspace', { threads: [captain, plain], preview: false })
    .loaded('thread', threadDetail(plain))
    .send(AppMessage.OpenedCaptainChat({ project: plain.project }))

  expect(story.model.newChatDraft?.captain).toEqual({ replaces: captain.id })
})

test('a side chat of a captain never leaves read only', () => {
  const id = ThreadId.make('side')
  const parent = { ...parentThread, captain: 'Former' } as const

  const chat = {
    ...otherThread,
    id,
    coordinator: parentId,
    sideChat: { access: 'ReadOnly' },
  } as const

  const edits = AppMessage.RequestedSideChange({
    id,
    change: { _tag: 'SetAccess', access: 'Edits' },
  })

  const started = (...threads: ReadonlyArray<ThreadSummary>) =>
    Story.start(AppNoDeps, { selected: parentId })
      .loaded('workspace', { preview: false, threads })
      .loaded('thread', parent)

  started(parent, chat).send(edits).expectNone()

  for (const row of [parent, parentThread]) {
    const unsent = started(row)
      .send(AppMessage.StartedSideChat({ parent: parentId, id }))
      .send(edits)

    expect(unsent.model.drafts[id]?.side).toMatchObject({ access: 'ReadOnly' })
  }
})

test('a saved side chat draft that allows edits starts read only beside a captain', () => {
  const id = ThreadId.make('side')
  const message = { text: 'Why?', mentions: [] }

  const story = Story.start(AppNoDeps, {
    selected: parentId,
    initialDrafts: [
      { thread: id, message, side: { ...newSideStart(parentThread), access: 'Edits' } },
    ],
  })
    .loaded('workspace', { preview: false, threads: [parentThread] })
    .loaded('thread', { ...parentThread, captain: 'Appointed' })
    .send(AppMessage.OpenedSideChat({ id }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('first') }))
    .resolve(SaveDraft, Component.noop)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { parent: parentId, text: 'Why?', access: 'ReadOnly' },
  ])
})

const composing = () => {
  const draft = {
    ...blankNewChatDraft,
    project: plain.project,
    captain: {},
    message: { text: 'Plan', mentions: [] },
  }

  const request = {
    inputId: InputId.make('first'),
    text: 'Plan',
    project: plain.project,
    checkout: { _tag: 'Current' },
    model: 'sol',
    thinking: 'low',
    speed: 'standard',
  } as const

  return {
    request,
    story: Story.start(AppNoDeps, { selected: null })
      .keepPending('workspace')
      .send(AppMessage.StartedChat({ project: plain.project }))
      .send(AppMessage.ChangedNewChatDraft({ draft }))
      .send(AppMessage.SubmittedChat({ inputId: request.inputId, request })),
  }
}

test('keeps a submitted captain draft stored until the server accepts it', () => {
  const { story, request } = composing()

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { draft: { captain: {}, message: { text: 'Plan' }, submitted: request } },
  ])

  story
    .resolve(SaveNewChatDraft, Component.noop)
    .send(
      AppMessage.CreatedThread({
        id: captain.id,
        pending: { inputId: request.inputId, text: 'Plan' },
        stored: true,
      }),
    )
    .resolve(RememberThread, undefined)

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([{ draft: null }])
})
