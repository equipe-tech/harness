import { test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { threadDetail, threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'
import { emptyMessage } from './workspace/message-draft.ts'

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

const opened = (changes: Partial<Entry>) =>
  HtmlScene.start(AppNoDeps, {
    selected: summary.id,
    directory: {
      active: 'studio',
      entries: [entry('local', 'Local', { threads: [] }), entry('studio', 'Studio', changes)],
      preparing: null,
    },
  })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary], preview: false })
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
