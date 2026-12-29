import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { ChangeThreadLifecycle } from './app-lifecycle.ts'
import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { button } from './button-locator.fixture.ts'
import { FocusArrival } from './workspace/arrival-focus.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveShellLayout } from './workspace/shell-layout.ts'

const schema: ThreadSummary = {
  id: ThreadId.make('schema'),
  title: 'Review schema',
  project: '/suite',
  projectName: 'Suite',
  provider: 'Codex',
  status: 'Done',
  alert: { kind: 'Done', sequence: 3 },
  lastActivityAt: 1,
}

const notes: ThreadSummary = {
  ...schema,
  id: ThreadId.make('notes'),
  title: 'Update notes',
  lastActivityAt: 2,
}

const live = { threads: [schema, notes], preview: false }
const completed = { state: 'Completed', revision: 'done', at: 10 } as const
const line = Locator.className('lifecycle-line')
const triage = HtmlLocator.role('group', { name: 'Inbox triage' })
const sidebar = HtmlLocator.role('complementary', { name: 'Workspace' })
const inTriage = (name: string) => Locator.inside(triage, HtmlLocator.role('button', { name }))

const triaging = (threads: ReadonlyArray<ThreadSummary> = live.threads) =>
  threadScene({ ...live, threads })(threadDetail(schema))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: /^Inbox/ }))
    .keepPending('inboxPreviews')
    .click(Locator.attr('data-inbox-thread', schema.id))
    .resolve(RememberThread, undefined)

const advanced = () =>
  triaging()
    .click(HtmlLocator.role('button', { name: 'Collapse workspace sidebar' }))
    .resolve(SaveShellLayout, Component.noop)
    .click(inTriage('Complete'))
    .resolve(ChangeThreadLifecycle, completed)
    .mounted(FocusArrival)
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(notes))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .expectMount(blankEditor)

test('reports a triage completion outside the sidebar after the advance and undoes it from there', () => {
  advanced()
    .expect(HtmlLocator.role('heading', { name: 'Update notes' }))
    .toExist()
    .expect(line)
    .toHaveText('Review schema completedUndo')
    .expect(line)
    .toHaveAttribute('role', 'status')
    .expect(Locator.inside(sidebar, Locator.text('Succeeded')))
    .toBeAbsent()
    .expect(Locator.inside(sidebar, button('Undo')))
    .toBeAbsent()
    .click(button('Undo'))
    .expectExact(
      issued(
        ChangeThreadLifecycle.make({
          id: schema.id,
          sequence: 0,
          revision: 'done',
          change: { _tag: 'Reopen' },
        }),
      ),
    )
    .expect(line)
    .toHaveText('Restoring Review schema…')
    .resolve(ChangeThreadLifecycle, { state: 'Active', revision: 'open', at: 11 })
    .expect(line)
    .toHaveText('Review schema restored')
    .click(button('Dismiss'))
    .expect(line)
    .toHaveText('')
})

test('keeps the Undo safeguards on the compact line', () => {
  advanced()
    .loaded('workspace', { ...live, reconnecting: true })
    .expect(button('Undo'))
    .toBeDisabled()
    .loaded('workspace', { ...live, threads: [{ ...schema, lifecycleSequence: 8 }, notes] })
    .click(button('Undo'))
    .expectNone()
    .expect(line)
    .toHaveText('Review schema not restored: Thread changed')
})

test('states why a triage completion was refused and stays on the thread', () => {
  triaging()
    .click(inTriage('Complete'))
    .fail(ChangeThreadLifecycle, new WorkspaceError({ reason: 'OpenRun' }))
    .expect(line)
    .toHaveText('Review schema not completed: Unfinished work')
    .expect(HtmlLocator.role('heading', { name: 'Review schema' }))
    .toExist()
    .expect(button('Undo'))
    .toBeAbsent()
})

test('reports the last completion on the overview', () => {
  triaging([schema])
    .click(inTriage('Complete'))
    .resolve(ChangeThreadLifecycle, completed)
    .expect(HtmlLocator.role('heading', { name: 'Inbox' }))
    .toExist()
    .expect(line)
    .toHaveText('Review schema completedUndo')
})

test('returns to the Inbox on the first Escape with the line still offering Undo', () => {
  advanced()
    .fireDocument('keydown', { key: 'Escape' })
    .expect(HtmlLocator.role('heading', { name: 'Inbox' }))
    .toExist()
    .expect(line)
    .toHaveText('Review schema completedUndo')
})

test('closes the narrow sidebar after a triage Snooze so that its line is in view', () => {
  triaging()
    .click(inTriage('Snooze'))
    .expect(sidebar)
    .toHaveAttribute('class', 'sidebar sidebar-open')
    .click(button('Indefinitely'))
    .click(button('Snooze (1)'))
    .resolve(ChangeThreadLifecycle, { state: 'Snoozed', revision: 'later', at: 10 })
    .expect(sidebar)
    .toHaveAttribute('class', 'sidebar')
    .expect(line)
    .toHaveText('Review schema snoozedUndo')
})
