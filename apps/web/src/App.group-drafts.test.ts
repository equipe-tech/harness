import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveNewChatDraft } from './workspace/saved-drafts.ts'

const alpha = { project: '/atlas', group: 'alpha' }
const beta = { project: '/atlas', group: 'beta' }
const other = { project: '/other', group: 'alpha' }

const draft = (text: string, target?: typeof alpha) => ({
  ...blankNewChatDraft,
  ...target,
  message: { text, mentions: [] },
})

const edit = (text: string, target?: typeof alpha) =>
  AppMessage.ChangedNewChatDraft({ draft: draft(text, target) })

const composing = () =>
  Story.start(AppNoDeps, { selected: null })
    .keepPending('workspace')
    .send(edit('Normal'))
    .send(AppMessage.StartedChat(alpha))
    .send(edit('Alpha', alpha))

test('switching before autosave keeps each project and group separate from the normal draft', () => {
  const story = composing()
    .send(AppMessage.StartedChat(beta))
    .send(edit('Beta', beta))
    .send(AppMessage.StartedChat(other))
    .send(edit('Other', other))
    .send(AppMessage.StartedChat({}))
    .send(AppMessage.ChangedNewChatDraft({ draft: null, start: 3 }))
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(story.model.chatGroup).toBeNull()

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { draft: { message: { text: 'Normal' } } },
    { draft: { project: '/atlas', group: 'alpha', message: { text: 'Alpha' } } },
    { draft: { project: '/atlas', group: 'beta', message: { text: 'Beta' } } },
    { draft: { project: '/other', group: 'alpha', message: { text: 'Other' } } },
  ])
})

const request = {
  ...alpha,
  inputId: InputId.make('first'),
  text: 'Alpha',
  checkout: { _tag: 'Current' },
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
} as const

const submitted = () =>
  composing()
    .send(AppMessage.SubmittedChat({ inputId: request.inputId, request }))
    .expectExact(SaveNewChatDraft, CreateThread)
    .resolve(SaveNewChatDraft, Component.noop)
    .keepPending(CreateThread)
    .send(AppMessage.StartedChat(beta))
    .send(edit('Beta', beta))

test('desktop close waits for a queued group clear after creation overtakes its save', () => {
  const story = Story.start(AppNoDeps, { selected: null })
    .keepPending('workspace')
    .send(AppMessage.StartedChat(alpha))
    .send(edit('Alpha', alpha))
    .send(AppMessage.SubmittedChat({ inputId: request.inputId, request }))
    .resolve(CreateThread, ThreadId.make('started'))
    .keepPending(SaveNewChatDraft)
    .resolve(RememberThread, undefined)
    .send(AppMessage.RequestedDraftFlush())
    .resolve(SaveNewChatDraft, Component.noop)

  story.resolve(SaveNewChatDraft, Component.noop).emitted({ _tag: 'FlushedDrafts', saved: true })
})

test('keeps the submitted draft for a reload until the server accepts, then clears only that draft', () => {
  const story = composing()
    .send(AppMessage.SubmittedChat({ inputId: request.inputId, request }))
    .expectExact(SaveNewChatDraft, CreateThread)

  expect(story.pending[0]?.command.args).toMatchObject({
    key: 'harness/new-chat-draft/["/atlas","alpha"]',
    draft: { group: 'alpha', message: { text: 'Alpha' }, submitted: request },
  })

  story
    .resolve(SaveNewChatDraft, Component.noop)
    .keepPending(CreateThread)
    .send(AppMessage.StartedChat(beta))
    .send(edit('Beta', beta))
    .resolve(CreateThread, ThreadId.make('started'))

  expect(story.pending.map(({ command }) => command.args)).toEqual([
    { key: 'harness/new-chat-draft/["/atlas","alpha"]', draft: null },
  ])

  expect(story.model.chatGroup).toBe('beta')
})

test('an accepted creation cannot clear a newer edit in the same group', () => {
  const story = submitted()
    .send(AppMessage.StartedChat(alpha))
    .send(edit('Replacement', alpha))
    .resolve(CreateThread, ThreadId.make('started'))
    .expectNone()
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { draft: { message: { text: 'Normal' } } },
    { draft: { group: 'alpha', message: { text: 'Replacement' } } },
    { draft: { group: 'beta', message: { text: 'Beta' } } },
  ])
})

test('a rejected group creation restores only its original draft after a switch', () => {
  const story = submitted()

  expect(story.pending[0]?.command.args).toMatchObject({
    inputId: 'first',
    project: '/atlas',
    group: 'alpha',
    text: 'Alpha',
  })

  story
    .fail(CreateThread, new WorkspaceError({ reason: 'InvalidSettings' }))
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(story.model).toMatchObject({ chatGroup: 'beta', creating: null })

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { draft: { message: { text: 'Normal' } } },
    {
      draft: {
        group: 'alpha',
        message: { text: 'Alpha' },
        submitted: { inputId: 'first', group: 'alpha' },
      },
    },
    { draft: { group: 'beta', message: { text: 'Beta' } } },
  ])
})

test('a rejected creation cannot overwrite a newer edit in the same group', () => {
  const story = submitted()
    .send(AppMessage.StartedChat(alpha))
    .send(edit('Replacement', alpha))
    .fail(CreateThread, new WorkspaceError({ reason: 'Unavailable' }))
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { draft: { message: { text: 'Normal' } } },
    { draft: { group: 'alpha', message: { text: 'Replacement' } } },
    { draft: { group: 'beta', message: { text: 'Beta' } } },
  ])
})

test('failed discard keeps the orphan and a late retry cannot erase a newer edit', () => {
  const discard = (revision: number) => AppMessage.DiscardedGroupDraft({ ...alpha, revision })

  const story = Story.start(AppNoDeps, {
    selected: null,
    initialGroupDrafts: [draft('Original', alpha)],
  })
    .loaded('workspace', { preview: false, threads: [] })
    .keepPending('projects')
    .send(AppMessage.StartedChat(alpha))
    .send(discard(0))
    .expectExact(SaveNewChatDraft)

  expect(story.pending[0]?.command.args).toEqual({
    key: 'harness/new-chat-draft/["/atlas","alpha"]',
    draft: null,
    discard: true,
  })

  story.fail(SaveNewChatDraft, 'Unsaved')

  expect(Object.values(story.model.groupDrafts)).toMatchObject([
    { save: 'DiscardFailed', draft: { message: { text: 'Original' } } },
  ])

  story
    .send(discard(0))
    .expectNone()
    .send(discard(1))
    .keepPending(SaveNewChatDraft)
    .send(edit('Revised', alpha))
    .resolve(SaveNewChatDraft, Component.noop)
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

  expect(story.model.chatGroup).toBe('alpha')

  expect(story.pending[0]?.command.args).toMatchObject({
    draft: { project: '/atlas', group: 'alpha', message: { text: 'Revised' } },
  })
})

const draftScene = (threads: ReadonlyArray<ThreadSummary>) =>
  HtmlScene.start(AppNoDeps, {
    selected: null,
    initialGroupDrafts: [draft('Original', alpha)],
  })
    .mounted(RailWidth)
    .loaded('workspace', { preview: false, threads })

test('a draft of a group with only completed and snoozed threads reopens from New chat', () => {
  const row: ThreadSummary = {
    id: ThreadId.make('done'),
    project: '/atlas',
    projectName: 'Atlas',
    provider: 'Codex',
    title: 'Released',
    lastActivityAt: null,
    status: 'Idle',
    group: { id: 'alpha', name: 'Release' },
  }

  const completed: ThreadSummary = {
    ...row,
    lifecycle: { state: 'Completed', revision: 'done-1', at: 1 },
  }

  const later: ThreadSummary = {
    ...row,
    id: ThreadId.make('later'),
    lifecycle: { state: 'Snoozed', revision: 'later-1', at: 2 },
  }

  const recovered = HtmlLocator.role('button', { name: /Original/ })

  draftScene([row, later])
    .keepPending('thread')
    .keepPending('recentThread')
    .expectMount(sidebarDrag([row], null, AppMessage.DroppedThreads))
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .click(HtmlLocator.role('button', { name: 'New chat' }))
    .expect(HtmlLocator.role('heading', { name: 'New chat' }))
    .toExist()
    .expect(recovered)
    .toBeAbsent()

  const scene = draftScene([completed, later])

  expect(scene.all(Locator.className('draft-recovery')).map(Locator.textOf)).toEqual([
    'Drafts from groups without active threadsAtlas · ReleaseOriginalOpen draft',
  ])

  scene.keepPending('projects').click(recovered)

  expect(scene.all(Locator.className('draft-recovery'))).toEqual([])
})

test('a discard that finds a newer copy keeps the editor open and explains why', () => {
  draftScene([])
    .keepPending('projects')
    .click(HtmlLocator.role('button', { name: /Original/ }))
    .click(HtmlLocator.role('button', { name: 'Discard draft' }))
    .fail(SaveNewChatDraft, 'NewerKept')
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Another tab saved a newer version, so it was not discarded. Reload to open it.')
    .expect(HtmlLocator.role('button', { name: 'Discard draft' }))
    .toExist()
})
