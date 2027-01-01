import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { threadDetail, threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { NewChat } from './workspace/components/NewChat.ts'
import { PanelWidth } from './workspace/components/PanelFrame.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { NewChatEvents } from './workspace/new-chat-definition.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'

type Entry = EnvironmentDirectory['entries'][number]

const summary = threadSummary({ id: ThreadId.make('review'), title: 'Review', status: 'Running' })
const detail = { ...threadDetail(summary), runId: RunId.make('run'), runStartedAt: 0 }

const entry = (id: string, name: string, changes: Partial<Entry> = {}): Entry => ({
  id,
  name,
  state: 'Online',
  threads: [summary],
  projects: [],
  stale: false,
  ...changes,
})

const directoryOf = (changes: Partial<Entry>): EnvironmentDirectory => ({
  active: 'studio',
  entries: [entry('local', 'Local', { threads: [] }), entry('studio', 'Studio', changes)],
  preparing: null,
})

const opened = (changes: Partial<Entry>, threads = [summary]) =>
  HtmlScene.start(AppNoDeps, { selected: summary.id, directory: directoryOf(changes) })
    .mounted(RailWidth)
    .loaded('workspace', { threads, preview: false })
    .mounted(FitComposerContext)
    .loaded('thread', detail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .keepPending('projects')
    .expectMount(
      ChipEditor({
        value: emptyMessage,
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )

const main = HtmlLocator.role('main')
const within = (locator: Locator.Locator) => Locator.inside(main, locator)
const banner = within(HtmlLocator.role('region', { name: 'Studio' }))
const button = (name: string) => within(HtmlLocator.role('button', { name }))
const editor = within(HtmlLocator.role('textbox', { name: 'Message draft' }))
const outdated = within(Locator.className('working-line'))

test('a connected node shows its run as current and lets the user stop it', () => {
  opened({}).expect(banner).toBeAbsent().expect(button('Stop run')).toBeDisabled(false)
})

test('a lost node marks the conversation as outdated and sends nothing while the draft stays editable', () => {
  const lost: ReadonlyArray<readonly [Partial<Entry>, string]> = [
    [{ state: 'Offline', reason: 'Connection', stale: true }, 'Reconnect'],
    [{ state: 'Revalidate', reason: 'Pairing', stale: true }, 'Check again'],
  ]

  for (const [changes, retry] of lost) {
    opened(changes)
      .expect(Locator.inside(banner, Locator.className('environment-summary')))
      .toHaveText('Showing the last update. Runs may still be going. You can write, but not send.')
      .expect(outdated)
      .toHaveText('Running at the last update')
      .expect(button('Stop run'))
      .toBeAbsent()
      .expect(button('Send message'))
      .toBeDisabled()
      .expect(editor)
      .toExist()
      .keydown(editor, 'Enter')
      .expectIgnored()
      .click(button(retry))
      .emitted(AppMessage.ConnectedEnvironment({ id: 'studio' }))
      .click(button('Go to Local'))
      .emitted(AppMessage.ChoseEnvironment({ id: 'local' }))
  }
})

test('an offline node that never loaded opens a new chat on request', () => {
  const offline = { state: 'Offline', reason: 'Connection', threads: [] } as const
  const draft = { ...blankNewChatDraft, message: { text: 'Plan the release', mentions: [] } }

  HtmlScene.start(AppNoDeps, { selected: null, directory: directoryOf(offline) })
    .mounted(RailWidth)
    .keepPending('workspace')
    .click(button('New chat'))
    .childEmit(NewChat, 'new-chat-0', NewChatEvents.ChangedDraft({ draft }))
    .expect(button('New chat'))
    .toBeAbsent()
})

const side = threadSummary({
  id: ThreadId.make('side'),
  title: 'Why half to even?',
  status: 'Running',
  coordinator: summary.id,
  sideChat: { access: 'ReadOnly' },
})

const action = (name: string) => HtmlLocator.role('button', { name })

test('a side chat on a node keeps its reply and stop, and offers no change that the relay refuses', () => {
  const sideRun = RunId.make('side-run')

  const scene = opened({}, [summary, side])
    .click(action('Open the environment panel'))
    .mounted(PanelWidth)
    .click(action('Side chats, 1 open'))
    .click(action('Why half to even?, Running'))
    .loaded('sideChat', { ...threadDetail(side), runId: sideRun, runStartedAt: 0 })

  const names = scene
    .all(HtmlLocator.role('button'))
    .map((node) => node.attrs?.['aria-label'] ?? Locator.textOf(node))

  for (const refused of [
    'Allow changes',
    'Finish side chat',
    'Open as thread',
    'Delete side chat',
  ]) {
    expect(names).not.toContain(refused)
  }

  expect(names).toContain('Add to chat')

  scene
    .expect(action('Stop side chat'))
    .toBeDisabled(false)
    .expect(HtmlLocator.role('textbox', { name: 'Side chat message' }))
    .toExist()
})

test('a side chat change sent from anywhere on a node never reaches the relay', () => {
  const story = Story.start(AppNoDeps, { selected: summary.id, directory: directoryOf({}) })
    .loaded('workspace', { threads: [summary, side], preview: false })
    .loaded('thread', detail)
    .keepPending('projects')
    .send(AppMessage.RequestedSideChange({ id: side.id, change: { _tag: 'Finish' } }))
    .send(AppMessage.RequestedSideDeletion({ id: side.id }))
    .send(AppMessage.ConfirmedSideDeletion())

  expect(story.model.sideChats.changes).toEqual({})
  expect(story.model.deletions).toEqual([])

  story.expectNone()
})
