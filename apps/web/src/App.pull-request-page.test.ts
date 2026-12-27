import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { PullRequestError } from '@harness/contracts/pull-request'
import type { PullRequest } from '@harness/contracts/pull-request'
import type { DiffFiles } from '@harness/contracts/pull-request-detail'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { pullRequestView } from './app-environment.ts'
import { detailArgs, filesArgs } from './app-pull-request-queries.ts'
import { blankEditor, issued, sent, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { PanelWidth } from './workspace/components/Workers.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { openFiles } from './workspace/diff-files.ts'
import { SendPullRequestChange } from './workspace/pull-request-commands.ts'
import { commentSlot, entryOpen, lineSlot, viewedSlot } from './workspace/pull-request-page.ts'
import {
  badge,
  commit,
  environment,
  layer,
  linked,
  pullRequestDetail,
} from './workspace/pull-request.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('alpha')
const target = { owner: 'acme', name: 'app', number: 236 }
const key = 'acme/app#236'
const newInputId = InputId.make('11111111-1111-4111-8111-111111111111')

const summary: ThreadSummary = {
  id,
  project: '/work/app',
  projectName: 'app',
  title: 'Ship the parser',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const workspace = { threads: [summary], preview: false }

const thread = threadDetail({ ...summary, status: 'Running' })

const stack = {
  source: 'Native' as const,
  base: 'main',
  position: 2,
  layers: [layer(227, { checks: 'Failing' }), layer(236)] as const,
}

const detailOf = (change: Partial<PullRequest> = {}) =>
  pullRequestDetail(linked(change), { body: `Body of ${change.number ?? 236}` })

const files: DiffFiles = {
  base: 'main',
  head: commit('a'),
  total: 1,
  files: [
    {
      path: 'src/totals.ts',
      state: 'Modified',
      additions: 1,
      deletions: 1,
      patch: '@@ -14,1 +14,1 @@\n-return round(a)\n+return round(b)',
    },
  ],
}

const received = (value = environment({ pullRequests: [linked({ stack })] })) =>
  AppMessage.ReceivedEnvironment({ id, value, failed: false })

const selectedLine = AppMessage.SelectedDiffLine({
  id,
  path: 'src/totals.ts',
  side: 'After',
  line: 14,
  extend: false,
})

const page = () => {
  const view = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)

  view.send(AppMessage.OpenedPullRequestView({ view: 'PullRequest' })).send(received())

  view.loaded('pullRequestDetail', detailOf())

  return view
}

const changes = (value = environment()) => {
  const view = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)

  view
    .send(AppMessage.OpenedPullRequestView({ view: 'Changes' }))
    .send(received(value))
    .loaded('pullRequestDetail', detailOf())
    .loaded('diffFiles', files)
    .send(selectedLine)
    .resolve(HtmlCommand.Focus, { found: true })

  return view
}

const panel = HtmlLocator.role('complementary', { name: 'Environment' })
const dockStatus = Locator.inside(panel, HtmlLocator.role('status'))

const idleDock = (value: ReturnType<typeof environment>) =>
  threadScene(workspace)(threadDetail(summary))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Open the environment panel' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription('thread-environment:"alpha",0,0', received(value))

test('shows a failed creation request in the empty Pulls tab', () => {
  idleDock(environment({ pullRequests: [] }))
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Pulls' })))
    .click(HtmlLocator.role('button', { name: 'Ask agent to open one' }))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .resolve(FocusComposer, Component.noop)
    .expect(dockStatus)
    .toHaveText('Sending to the agent…')
    .fail(SaveDraft, 'Unsaved')
    .expectNone()
    .expect(dockStatus)
    .toHaveText('Could not confirm delivery.')
})

test('keeps line delivery visible in Changes after the comment editor closes', () => {
  const editor = HtmlLocator.role('textbox', { name: 'Comment on the selected lines' })

  const view = idleDock(environment())
    .mounted(ReturnFocus)
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: /^Changes/u })))
    .loaded('pullRequestDetail', detailOf())
    .loaded('diffFiles', files)
    .click(HtmlLocator.role('button', { name: 'Comment on new line 14' }))
    .resolve(HtmlCommand.Focus, { found: true })
    .type(editor, 'Round once')
    .click(HtmlLocator.role('button', { name: 'Send to agent' }))
    .expect(editor)
    .toBeAbsent()
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
    .expect(dockStatus)
    .toHaveText('Sending to the agent…')

  view
    .resolve(SendThreadInput, sent(view).inputId)
    .expect(dockStatus)
    .toHaveText('Sent to the agent.')
})

test('groups a stack in the pull request list and opens an entry from it', () => {
  const list = Locator.inside(panel, HtmlLocator.role('region', { name: 'Pull requests' }))
  const pulls = Locator.inside(panel, HtmlLocator.role('button', { name: 'Pulls, 3' }))

  const pullRequests = [
    linked({ stack }),
    linked(
      { number: 227, checks: 'Failing', stack: { ...stack, position: 1 } },
      { current: false },
    ),
    linked({ number: 90, state: 'Merged' }, { source: 'Manual', current: false }),
  ]

  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Open the environment panel' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription('thread-environment:"alpha",0,0', received(environment({ pullRequests })))
    .click(pulls)
    .expect(Locator.inside(list, HtmlLocator.role('listitem')))
    .toHaveCount(4)
    .expect(Locator.inside(list, Locator.text('Checks failing')))
    .toExist()
    .click(Locator.inside(list, Locator.text('Layer 90')))
    .loaded('pullRequestDetail', detailOf({ number: 90 }))
    .expect(Locator.inside(panel, Locator.text('Body of 90')))
    .toExist()
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'All pull requests' })))
    .resolve(HtmlCommand.Focus, { found: true })
    .expect(list)
    .toExist()
})

test('marks the checked out layer that another pull request brings into the list', () => {
  const layers = [layer(227), layer(236)] as const

  const pullRequests = [
    linked({ number: 227 }),
    linked({ stack: { ...stack, layers } }, { current: false }),
  ]

  const current = Locator.and(HtmlLocator.role('listitem'), Locator.attr('aria-current', 'true'))

  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Open the environment panel' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription('thread-environment:"alpha",0,0', received(environment({ pullRequests })))
    .mounted(ReturnFocus)
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Pulls, 2' })))
    .expect(Locator.inside(panel, current))
    .toHaveCount(1)
    .expect(Locator.inside(current, Locator.text('Layer 227')))
    .toExist()
})

test('keeps the last pull requests with a retry when their updates fail', () => {
  const pullRequests = [linked(), linked({ number: 90 }, { source: 'Manual', current: false })]
  const list = Locator.inside(panel, HtmlLocator.role('region', { name: 'Pull requests' }))
  const alert = Locator.inside(list, HtmlLocator.role('alert'))

  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Open the environment panel' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription('thread-environment:"alpha",0,0', received(environment({ pullRequests })))
    .mounted(ReturnFocus)
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Pulls, 2' })))
    .expect(alert)
    .toBeAbsent()
    .subscription(
      'thread-environment:"alpha",0,0',
      AppMessage.ReceivedEnvironment({ id, value: null, failed: true }),
    )
    .expect(Locator.inside(list, Locator.text('Layer 90')))
    .toExist()
    .click(Locator.inside(alert, HtmlLocator.role('button', { name: 'Retry' })))
    .subscription('thread-environment:"alpha",1,0', received(environment({ pullRequests })))
    .expect(alert)
    .toBeAbsent()
})

test('names the layer opened from the list in Changes before and after its detail loads', () => {
  const changesTab = Locator.inside(panel, HtmlLocator.role('button', { name: /^Changes/u }))

  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Open the environment panel' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription('thread-environment:"alpha",0,0', received())
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Pulls, 2' })))
    .click(Locator.inside(panel, Locator.text('Layer 227')))
    .expect(changesTab)
    .toHaveAttribute('title', 'Changes in #227')
    .expect(changesTab)
    .toHaveText('Changes')
    .loaded('pullRequestDetail', detailOf({ number: 227, additions: 7 }))
    .expect(Locator.inside(changesTab, Locator.text('+7')))
    .toExist()
})

test('reads the changes of the layer opened from the list after a return to the list', () => {
  const view = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(AppMessage.OpenedPullRequestView({ view: 'Pulls' }))
    .send(received())
    .send(AppMessage.ShownPullRequest({ id, target: { ...target, number: 227 } }))
    .loaded('pullRequestDetail', detailOf({ number: 227 }))
    .send(AppMessage.OpenedPullRequestView({ view: 'Pulls' }))

  const scope = () => ({
    model: view.model,
    queries: { workspace: AsyncResult.success(workspace) },
  })

  expect(detailArgs(scope(), id)).toBeUndefined()

  view.send(AppMessage.OpenedPullRequestView({ view: 'Changes' }))

  expect(filesArgs(scope(), id)?.target).toEqual({ owner: 'acme', name: 'app', number: 227 })
})

test('opens the remaining pull request when the selected one is unlinked', () => {
  const other = linked({ number: 90 }, { source: 'Manual', current: false })
  const back = HtmlLocator.role('button', { name: 'All pull requests' })

  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Open the environment panel' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription(
      'thread-environment:"alpha",0,0',
      received(environment({ pullRequests: [linked(), other] })),
    )
    .mounted(ReturnFocus)
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Pulls, 2' })))
    .click(Locator.inside(panel, Locator.text('Layer 90')))
    .loaded('pullRequestDetail', detailOf({ number: 90 }))
    .click(Locator.inside(panel, back))
    .resolve(HtmlCommand.Focus, { found: true })
    .subscription(
      'thread-environment:"alpha",0,0',
      received(environment({ pullRequests: [linked()] })),
    )
    .loaded('pullRequestDetail', detailOf())
    .expect(Locator.inside(panel, Locator.text('Body of 236')))
    .toExist()
})

const pill = HtmlLocator.role('button', { name: 'Open pull request #236: Blocked by #227' })

const pageScene = (value?: ReturnType<typeof environment>) =>
  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .subscription(
      'pull-request-badges:0',
      AppMessage.ReceivedPullRequestBadges({
        badges: [
          badge({
            status: { kind: 'BlockedBelow', blocker: 227 },
            stack: { position: 3, size: 3 },
          }),
        ],
      }),
    )
    .click(pill)
    .expectMount(PanelWidth({ width: 420 }))
    .expect(pill)
    .toBeAbsent()
    .subscription('thread-environment:"alpha",0,0', received(value))

test('swaps to the blocking layer and never shows the previous detail', () => {
  pageScene()
    .loaded('pullRequestDetail', detailOf({ stack }))
    .expect(Locator.inside(panel, Locator.text('Body of 236')))
    .toExist()
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Open #227' })))
    .expect(Locator.inside(panel, Locator.text('Body of 236')))
    .toBeAbsent()
    .loaded('pullRequestDetail', detailOf({ number: 227 }))
    .expect(Locator.inside(panel, Locator.text('Body of 227')))
    .toExist()
})

test('opens a folded conversation to reply and drops the reply when it folds again', () => {
  const view = page().send(AppMessage.OpenedReply({ conversation: 'PRRT_1' }))

  view.resolve(HtmlCommand.Focus, { found: true })

  expect(entryOpen(view.model.pullRequests.page, ['PRRT_1'])).toBe(true)

  view
    .send(AppMessage.EditedPageText({ slot: 'reply:PRRT_1', text: 'Done' }))
    .send(AppMessage.ToggledActivityEntry({ entries: ['PRRT_1'], open: false }))

  expect(entryOpen(view.model.pullRequests.page, ['PRRT_1'])).toBe(false)

  expect(view.model.pullRequests.page.reply).toBeNull()

  expect(view.model.pullRequests.page.texts['reply:PRRT_1']).toBe('Done')
})

const conversation = (thread: string, author: string, body: string, omitted = 0) => ({
  _tag: 'Conversation' as const,
  id: thread,
  path: 'src/totals.ts',
  line: 14,
  resolved: false,
  outdated: false,
  comments: [{ id: `${thread}-first`, author, body, at: 0 }] as const,
  omitted,
  at: 0,
})

test.each([
  [1, 'and 1 more reply'],
  [2, 'and 2 more replies'],
])('labels a count of %d omitted thread replies', (omitted, note) => {
  pageScene()
    .loaded('pullRequestDetail', {
      ...detailOf(),
      activity: [conversation('PRRT_1', 'ayla', 'round before?', omitted)],
    })
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: /round before/u })))
    .expect(Locator.inside(panel, Locator.text(note, { exact: true })))
    .toExist()
})

test.each(['```\nexpected result: 42\n```', '---'])('opens a review without prose: %j', (body) => {
  const review = {
    _tag: 'Review' as const,
    id: 'PRR_1',
    author: 'ayla',
    state: 'ChangesRequested' as const,
    body,
    at: 0,
  }

  const activity = Locator.inside(panel, HtmlLocator.role('region', { name: 'Activity' }))
  const entry = Locator.inside(activity, HtmlLocator.role('button', { name: /requested changes/u }))

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), activity: [review] })
    .expect(entry)
    .toHaveAttribute('aria-expanded', 'false')
    .click(entry)
    .expect(entry)
    .toHaveAttribute('aria-expanded', 'true')
    .expect(Locator.inside(activity, Locator.className('markdown')))
    .toExist()
})

const commitRun = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    _tag: 'Commit' as const,
    id: `sha-${from - index}`,
    author: 'ayla',
    headline: `Commit ${from - index}`,
    at: from - index,
  }))

test('keeps an open run of commits open when a push drops its oldest commit from the feed', () => {
  const run = Locator.inside(panel, HtmlLocator.role('button', { name: /3 commits/u }))
  const view = pageScene()

  view
    .loaded('pullRequestDetail', { ...detailOf(), activity: commitRun(3, 3) })
    .click(run)
    .loaded('pullRequestDetail', { ...detailOf(), activity: commitRun(4, 3) })
    .expect(run)
    .toHaveAttribute('aria-expanded', 'true')
    .expect(Locator.inside(panel, Locator.text('Commit 4')))
    .toExist()
    .click(run)
    .expect(run)
    .toHaveAttribute('aria-expanded', 'false')
})

test('keeps a newer reply open when a folded one finishes posting', () => {
  const activity = Locator.inside(panel, HtmlLocator.role('region', { name: 'Activity' }))
  const entry = (name: RegExp) => Locator.inside(activity, HtmlLocator.role('button', { name }))
  const reply = Locator.inside(activity, HtmlLocator.role('button', { name: 'Reply' }))
  const editor = Locator.inside(activity, HtmlLocator.role('textbox', { name: 'Reply' }))

  const conversations = [
    conversation('PRRT_1', 'ayla', 'round before?'),
    conversation('PRRT_2', 'bruno', 'rename this?'),
  ]

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), activity: conversations })
    .click(entry(/ayla/u))
    .click(reply)
    .resolve(HtmlCommand.Focus, { found: true })
    .type(editor, 'First')
    .click(reply)
    .keepPending(SendPullRequestChange)
    .click(entry(/ayla/u))
    .expect(editor)
    .toBeAbsent()
    .click(entry(/bruno/u))
    .click(reply)
    .resolve(HtmlCommand.Focus, { found: true })
    .type(editor, 'Second')
    .resolve(SendPullRequestChange, Component.noop)
    .expect(entry(/ayla/u))
    .toHaveAttribute('aria-expanded', 'false')
    .expect(entry(/bruno/u))
    .toHaveAttribute('aria-expanded', 'true')
    .expect(editor)
    .toHaveValue('Second')
})

test('keeps a comment that GitHub refused and clears it once it is posted', () => {
  const slot = commentSlot(key)
  const view = page()

  const post = AppMessage.RequestedPullRequestChange({
    id,
    target,
    slot,
    change: { _tag: 'Comment', body: 'Looks right' },
  })

  view
    .send(AppMessage.EditedPageText({ slot, text: 'Looks right' }))
    .send(post)
    .fail(SendPullRequestChange, new PullRequestError({ reason: 'Refused', detail: 'Locked.' }))

  expect(view.model.pullRequests.page.texts[slot]).toBe('Looks right')

  expect(view.model.pullRequests.page.changes).toMatchObject([
    { slot, status: 'Failed', detail: 'Locked.' },
  ])

  view.send(post).resolve(SendPullRequestChange, Component.noop)

  expect(view.model.pullRequests.page.texts[slot]).toBeUndefined()

  expect(view.model.pullRequests.page.changes).toEqual([])
})

test('posts a comment once while its first request is pending', () => {
  const post = AppMessage.RequestedPullRequestChange({
    id,
    target,
    slot: commentSlot(key),
    change: { _tag: 'Comment', body: 'Once' },
  })

  const view = page().send(post).keepPending(SendPullRequestChange).send(post)

  expect(view.pending).toHaveLength(1)
})

const autoMergeSwitch = Locator.inside(panel, HtmlLocator.role('switch', { name: 'Auto-merge' }))

const autoMergeWrite = (method: 'Squash' | null) =>
  issued(
    SendPullRequestChange.make({
      id,
      target,
      change: { _tag: 'AutoMerge', method, head: commit('a') },
    }),
  )

test('turns off the auto-merge that GitHub accepted before the page is read again', () => {
  pageScene()
    .loaded('pullRequestDetail', { ...detailOf({ observedAt: 5 }), canAutoMerge: true })
    .click(autoMergeSwitch)
    .expectExact(autoMergeWrite('Squash'))
    .resolve(SendPullRequestChange, Component.noop)
    .keepPending('pullRequestDetail')
    .expect(autoMergeSwitch)
    .toHaveAttribute('aria-checked', 'true')
    .click(autoMergeSwitch)
    .expectExact(autoMergeWrite(null))
})

test('turns auto-merge on again right after GitHub accepted turning it off', () => {
  const autoMerge = { method: 'Squash' as const }

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf({ observedAt: 5 }), autoMerge })
    .click(autoMergeSwitch)
    .expectExact(autoMergeWrite(null))
    .resolve(SendPullRequestChange, Component.noop)
    .keepPending('pullRequestDetail')
    .expect(autoMergeSwitch)
    .toHaveAttribute('aria-checked', 'false')
    .click(autoMergeSwitch)
    .expectExact(autoMergeWrite('Squash'))
})

test('takes a newer read over the auto-merge that GitHub accepted before it', () => {
  pageScene()
    .loaded('pullRequestDetail', { ...detailOf({ observedAt: 5 }), canAutoMerge: true })
    .click(autoMergeSwitch)
    .resolve(SendPullRequestChange, Component.noop)
    .loaded('pullRequestDetail', { ...detailOf({ observedAt: 6 }), canAutoMerge: true })
    .expect(autoMergeSwitch)
    .toHaveAttribute('aria-checked', 'false')
})

test('turns off auto-merge from the maximized changes', () => {
  const autoMerge = { method: 'Squash' as const }

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), autoMerge })
    .click(HtmlLocator.role('button', { name: 'Maximize the environment panel' }))
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: /^Changes/u })))
    .loaded('diffFiles', files)
    .click(autoMergeSwitch)
    .expectExact(autoMergeWrite(null))
})

const activityRegion = Locator.inside(panel, HtmlLocator.role('region', { name: 'Activity' }))

const inActivity = (role: 'button' | 'textbox', name: string | RegExp) =>
  Locator.inside(activityRegion, HtmlLocator.role(role, { name }))

test('replies from the merge panel to a conversation that the commits filter hides', () => {
  const reviewed = linked({ review: 'ChangesRequested', unresolved: 1 })
  const entry = inActivity('button', /ayla/u)

  pageScene(environment({ pullRequests: [reviewed] }))
    .loaded(
      'pullRequestDetail',
      pullRequestDetail(reviewed, {
        activity: [...commitRun(9, 1), conversation('PRRT_1', 'ayla', 'round before?')],
      }),
    )
    .childEmit(Menu, 'activity-filter', { _tag: 'Picked', value: 'Commits' })
    .expect(entry)
    .toBeAbsent()
    .click(
      Locator.inside(
        Locator.inside(panel, HtmlLocator.role('region', { name: 'Merge' })),
        HtmlLocator.role('button', { name: 'Reply' }),
      ),
    )
    .resolve(HtmlCommand.Focus, { found: true })
    .expect(entry)
    .toHaveAttribute('aria-expanded', 'true')
    .expect(inActivity('textbox', 'Reply'))
    .toExist()
})

const remarks = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    _tag: 'Comment' as const,
    id: `IC_${from - index}`,
    author: 'ayla',
    body: `Remark ${from - index}`,
    at: from - index,
  }))

test('keeps the control that shows older activity after it is used', () => {
  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), activity: remarks(12, 12) })
    .click(inActivity('button', 'Show 5 older'))
    .expect(inActivity('button', /Remark 1\D/u))
    .toExist()
    .expect(inActivity('button', 'Show fewer'))
    .toHaveAttribute('aria-expanded', 'true')
})

test('keeps the focused entry on the page when a newer one arrives', () => {
  const oldest = inActivity('button', /Remark 5\D/u)

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), activity: remarks(12, 12) })
    .fire(oldest, 'focusin')
    .loaded('pullRequestDetail', { ...detailOf(), activity: remarks(13, 13) })
    .expect(oldest)
    .toExist()
    .fire(inActivity('button', /Remark 13\D/u), 'focusin')
    .expect(oldest)
    .toBeAbsent()
})

test('turns off auto-merge from its switch', () => {
  const autoMerge = { method: 'Squash' as const }

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), autoMerge })
    .click(Locator.inside(panel, HtmlLocator.role('switch', { name: 'Auto-merge' })))
    .expectExact(
      issued(
        SendPullRequestChange.make({
          id,
          target,
          change: { _tag: 'AutoMerge', method: null, head: commit('a') },
        }),
      ),
    )
})

const sameNamed = [
  { id: 'CR_job', name: 'CI / lint', state: 'Failing', url: 'https://ci.test/job' },
  { id: 'SC_status', name: 'CI / lint', state: 'Failing', url: 'https://ci.test/status' },
  { id: 'CR_build', name: 'build', state: 'Passing', url: null },
] as const

test('asks the agent to fix the picked check of two with one name', () => {
  const view = page()
    .send(received(environment({ pullRequests: [linked({ checkRuns: sameNamed })] })))
    .send(AppMessage.RequestedCheckFix({ id, pullRequest: key, check: 'SC_status', newInputId }))

  const text = view.model.drafts[id]?.message.text ?? ''

  expect(text).toStartWith('Fix the failing check `SC_status` of pull request #236')

  expect(text).toContain('gh api graphql -f id=SC_status')

  expect(text).not.toMatch(/lint|ci\.test/u)
})

test.each([
  [
    'a check that passed',
    'CR_build',
    environment({ pullRequests: [linked({ checkRuns: sameNamed })] }),
    false,
  ],
  [
    'a check that a new run replaced',
    'CR_gone',
    environment({ pullRequests: [linked({ checkRuns: sameNamed })] }),
    false,
  ],
  [
    'a merged pull request',
    'CR_job',
    environment({ pullRequests: [linked({ checkRuns: sameNamed, state: 'Merged' })] }),
    false,
  ],
  ['a checkout that failed to update', 'CR_job', null, true],
] as const)('sends no request to fix %s', (_, check, value, failed) => {
  const view = page()
    .send(received(environment({ pullRequests: [linked({ checkRuns: sameNamed })] })))
    .send(AppMessage.ReceivedEnvironment({ id, value, failed }))
    .send(AppMessage.RequestedCheckFix({ id, pullRequest: key, check, newInputId }))

  expect(view.model.drafts[id]?.message.text ?? '').toBe('')
})

const branchUpdate = Locator.inside(
  Locator.inside(panel, HtmlLocator.role('region', { name: 'Branch' })),
  HtmlLocator.role('button', { name: 'Update branch' }),
)

const behindPage = (change: Partial<PullRequest>) => {
  const subject = linked(change)

  return pageScene(environment({ pullRequests: [subject] })).loaded(
    'pullRequestDetail',
    pullRequestDetail(subject, { behindBy: 3 }),
  )
}

test('keeps the update of a branch disabled while its checkout is not verified', () => {
  behindPage({})
    .expect(branchUpdate)
    .toHaveAttribute('disabled', false)
    .subscription(
      'thread-environment:"alpha",0,0',
      AppMessage.ReceivedEnvironment({ id, value: null, failed: true }),
    )
    .expect(branchUpdate)
    .toBeDisabled()
})

test('shows a layer that merged after its page was read as merged', () => {
  const layers = [layer(227, { state: 'Merged', observedAt: 5 }), layer(236)] as const

  pageScene()
    .loaded('pullRequestDetail', detailOf({ stack }))
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Open #227' })))
    .loaded('pullRequestDetail', detailOf({ number: 227, observedAt: 3 }))
    .expect(Locator.inside(panel, Locator.text('Merged into main')))
    .toBeAbsent()
    .subscription(
      'thread-environment:"alpha",0,0',
      received(environment({ pullRequests: [linked({ stack: { ...stack, layers } })] })),
    )
    .expect(Locator.inside(panel, Locator.text('Merged into main')))
    .toExist()
})

test('says that a queued pull request is behind without an update', () => {
  behindPage({ usesQueue: true, queue: { position: 1 } })
    .expect(Locator.inside(panel, Locator.text('3 commits behind main')))
    .toExist()
    .expect(branchUpdate)
    .toBeAbsent()
})

const submitLine = AppMessage.SubmittedLineComment({ id, newInputId })
const editLine = (text: string) => AppMessage.EditedPageText({ slot: lineSlot(id, key), text })

test.each([
  ['running', thread, 'x'.repeat(9950)],
  ['idle', threadDetail(summary), `  Round the total\n${'x'.repeat(9900)}\nKeep the discount.  `],
] as const)('keeps the entire oversized line comment when the thread is %s', (_, detail, text) => {
  const view = changes().loaded('thread', detail).send(editLine(text)).send(submitLine)

  expect(view.model.drafts[id]?.message.text ?? '').toBe('')
  expect(view.pending).toEqual([])
  expect(view.model.pullRequests.page.texts[lineSlot(id, key)]).toBe(text)

  expect(view.model.pullRequests.page.selection).toEqual({
    path: 'src/totals.ts',
    side: 'After',
    from: 14,
    to: 14,
  })

  expect(view.model.pullRequests.page.changes).toMatchObject([
    { slot: lineSlot(id, key), status: 'Failed', detail: expect.stringContaining('too long') },
  ])

  view.send(editLine('Round once'))

  expect(view.model.pullRequests.page.changes).toEqual([])
})

test('submits every line, the diff context and the safety rules at the message limit', () => {
  const text = `  ${'x'.repeat(9836)}\nStop.  `

  const view = changes()
    .loaded('thread', threadDetail(summary))
    .send(editLine(text))
    .send(submitLine)

  expect(view.model.drafts[id]?.submission?.input.text).toBe(
    [
      `On \`src/totals.ts\`, line 14: ${text}`,
      '',
      'This is about the diff of pull request #236 of `acme/app`.',
      'Never push to the default branch. Do not merge any pull request.',
    ].join('\n'),
  )
})

test('sends a line comment to the agent without a GitHub post', () => {
  const view = changes().send(editLine('Round after the discount')).send(submitLine)

  const text = view.model.drafts[id]?.message.text

  expect(text).toStartWith('On `src/totals.ts`, line 14: Round after the discount')

  expect(view.pending.some(({ command }) => command.name === SendPullRequestChange.name)).toBe(
    false,
  )

  expect(view.model.pullRequests.page.selection).toBeNull()

  expect(view.model.workerPanel).toMatchObject({ open: true, view: 'Changes' })
})

const editMessage = (text: string) =>
  AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null })

test('confirms a line request on its own echo, not the GitHub post or the draft save', () => {
  const view = changes()
    .loaded('thread', threadDetail(summary))
    .send(editLine('Round once'))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .resolve(SendPullRequestChange, Component.noop)
    .expectExact(SaveDraft)

  const notice = () =>
    pullRequestView(AsyncResult.success(workspace), threadDetail(summary), view.model).notice

  expect(notice()).toBe('Sending to the agent…')

  view.resolve(SaveDraft, Component.noop).expectExact(SendThreadInput)

  expect(view.pending[0]?.command.args).toMatchObject({
    id,
    inputId: newInputId,
    text: expect.stringContaining('On `src/totals.ts`, line 14: Round once'),
  })

  expect(notice()).toBe('Sending to the agent…')

  view
    .keepPending(SendThreadInput)
    .loaded('pullRequestDetail', detailOf())
    .loaded('diffFiles', files)
    .send(editMessage('Check tax next'))
    .loaded('thread', {
      ...threadDetail(summary),
      timeline: [
        {
          _tag: 'Message',
          role: 'User',
          sequence: 1,
          sentAt: null,
          inputId: newInputId,
          text: 'Round once',
        },
      ],
    })
    .subscription(`echo-${id}-${newInputId}`, AppMessage.EchoedDraft({ id, inputId: newInputId }))

  expect(notice()).toBe('Sent to the agent.')

  view
    .resolve(SaveDraft, Component.noop)
    .send(AppMessage.SettledPullRequestCopy({ id, copied: true }))
    .resolve(SendThreadInput, newInputId)
    .expectNone()

  expect(view.model.pullRequests.notice).toEqual({ id, text: 'Link copied.' })
  expect(notice()).toBe('Link copied. Sent to the agent.')
  expect(view.model.drafts[id]?.message.text).toBe('Check tax next')
})

test('a late GitHub post keeps its agent request in the original thread after navigation', () => {
  const other = { ...summary, id: ThreadId.make('beta') }
  const message = { text: 'Review the docs', mentions: [] }

  const view = changes()
    .loaded('workspace', { threads: [summary, other], preview: false })
    .loaded('thread', threadDetail(summary))
    .send(editLine('Round once'))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .keepPending(SendPullRequestChange)
    .send(AppMessage.PickedThread({ id: other.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(other))
    .send(AppMessage.EditedDraft({ id: other.id, message, caret: null }))
    .send(AppMessage.SettledPullRequestCopy({ id: other.id, copied: true }))
    .resolve(SendPullRequestChange, Component.noop)
    .expectNone()

  expect(view.model.drafts[id]?.message.text).toStartWith('On `src/totals.ts`, line 14: Round once')
  expect(view.model.drafts[other.id]?.message).toEqual(message)
  expect(view.model.pullRequests.notice).toEqual({ id: other.id, text: 'Link copied.' })
})

test('posts a line request that is already in a full message draft without adding a copy', () => {
  const text = 'x'.repeat(9846)
  const view = changes().send(editLine(text)).send(submitLine)
  const original = view.model.drafts[id]?.message.text

  expect(original).toHaveLength(10_000)

  view
    .send(selectedLine)
    .resolve(HtmlCommand.Focus, { found: true })
    .send(editLine(text))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .resolve(SendPullRequestChange, Component.noop)

  expect(view.model.drafts[id]?.message.text).toBe(original)
  expect(view.model.pullRequests.page.selection).toBeNull()
})

test('distinguishes line comments with the same first line before the first echo', () => {
  const next = AppMessage.SubmittedLineComment({ id, newInputId: InputId.make('second') })

  const view = changes()
    .loaded('thread', threadDetail(summary))
    .send(editLine('Round once\nBefore the discount.'))
    .send(submitLine)
    .resolve(SaveDraft, Component.noop)
    .resolve(SendThreadInput, newInputId)
    .resolve(SaveDraft, Component.noop)
    .send(selectedLine)
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.ToggledGitHubPost())
    .send(editLine('Round once\nBefore the discount.'))
    .send(next)

  expect(view.pending).toEqual([])
  expect(view.model.drafts[id]?.awaitingEcho?.text).toContain('Before the discount.')

  view
    .send(editLine('Round once\nAfter the discount.'))
    .send(next)
    .keepPending(SendPullRequestChange)
    .send(AppMessage.EchoedDraft({ id, inputId: newInputId }))
    .resolve(SaveDraft, Component.noop)
    .resolve(SendPullRequestChange, Component.noop)

  expect(view.model.drafts[id]?.message.text).toContain('Round once\nAfter the discount.')
})

test('posts a fitting line while another message sends and keeps a retry for the agent', () => {
  const view = changes()
    .loaded('thread', threadDetail(summary))
    .send(editMessage('Working'))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('unrelated') }))
    .keepPending(SaveDraft)
    .send(editLine('Round once'))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .resolve(SendPullRequestChange, Component.noop)

  expect(view.model.drafts[id]?.submission?.input.text).toBe('Working')
  expect(view.model.pullRequests.page.alsoPost).toBe(false)
  expect(view.model.pullRequests.page.texts[lineSlot(id, key)]).toBe('Round once')
  expect(view.model.pullRequests.page.changes).toMatchObject([{ status: 'Failed' }])
})

test('checks room in the message draft before also posting on GitHub', () => {
  const message = 'x'.repeat(9840)

  const view = changes()
    .send(editMessage(message))
    .send(editLine('Round after the discount'))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)

  expect(view.pending).toEqual([])
  expect(view.model.drafts[id]?.message.text).toBe(message)
  expect(view.model.pullRequests.page.alsoPost).toBe(true)

  expect(view.model.pullRequests.page.changes).toMatchObject([
    { status: 'Failed', detail: expect.stringContaining('draft') },
  ])

  view.send(editMessage('First')).send(submitLine).resolve(SendPullRequestChange, Component.noop)

  expect(view.model.drafts[id]?.message.text).toStartWith(
    'First\n\nOn `src/totals.ts`, line 14: Round after the discount',
  )

  expect(view.model.pullRequests.page.selection).toBeNull()
})

test('retries only the agent if the message draft fills while GitHub is posting', () => {
  const view = changes()
    .send(editLine('Round after the discount'))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .keepPending(SendPullRequestChange)
    .send(editMessage('x'.repeat(9900)))
    .send(AppMessage.ChangedPagePopover({ popover: 'Stack' }))
    .resolve(SendPullRequestChange, Component.noop)

  expect(view.model.pullRequests.page.popover).toBe('Stack')

  expect(view.model.pullRequests.page.changes).toMatchObject([
    { status: 'Failed', detail: expect.stringContaining('draft') },
  ])

  expect(view.model.pullRequests.page.alsoPost).toBe(false)
  expect(view.model.pullRequests.page.texts[lineSlot(id, key)]).toBe('Round after the discount')

  view
    .loaded('pullRequestDetail', detailOf())
    .loaded('diffFiles', files)
    .send(editMessage(''))
    .send(submitLine)

  expect(view.pending).toEqual([])
  expect(view.model.drafts[id]?.message.text).toContain('Round after the discount')
  expect(view.model.pullRequests.page.changes).toEqual([])
  expect(view.model.pullRequests.page.selection).toBeNull()
})

test('restores the original range for an agent retry after visiting another layer', () => {
  const view = changes(environment({ pullRequests: [linked({ stack })] }))
    .send(editLine('Round after the discount'))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .keepPending(SendPullRequestChange)
    .send(AppMessage.ShownPullRequest({ id, target: { ...target, number: 227 } }))
    .loaded('pullRequestDetail', detailOf({ number: 227 }))
    .loaded('diffFiles', files)
    .send(editMessage('x'.repeat(9900)))
    .resolve(SendPullRequestChange, Component.noop)

  expect(view.model.pullRequests.page.selection).toBeNull()

  view
    .loaded('pullRequestDetail', detailOf({ number: 227 }))
    .loaded('diffFiles', files)
    .send(AppMessage.ShownPullRequest({ id, target }))
    .loaded('pullRequestDetail', detailOf())
    .loaded('diffFiles', files)

  expect(view.model.pullRequests.page.selection).toEqual({
    path: 'src/totals.ts',
    side: 'After',
    from: 14,
    to: 14,
  })

  expect(view.model.pullRequests.page.alsoPost).toBe(false)

  view.send(editMessage('')).send(submitLine)

  expect(view.model.drafts[id]?.message.text).toStartWith(
    'On `src/totals.ts`, line 14: Round after the discount',
  )

  expect(view.pending).toEqual([])
})

test('keeps a withdrawn GitHub choice when reopening a refused line', () => {
  const view = changes()
    .send(editMessage('x'.repeat(9900)))
    .send(editLine('Round once'))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .send(AppMessage.ToggledGitHubPost())
    .send(AppMessage.ShownPullRequest({ id, target }))
    .send(editMessage(''))
    .send(submitLine)

  expect(view.pending).toEqual([])
  expect(view.model.drafts[id]?.message.text).toContain('Round once')
})

const lineWrite = (body: string) =>
  issued(
    SendPullRequestChange.make({
      id,
      target,
      change: {
        _tag: 'LineComment',
        path: 'src/totals.ts',
        side: 'After',
        from: 14,
        to: 14,
        head: commit('a'),
        body,
      },
    }),
  )

test('posts on GitHub first, so a refused post reaches the agent only after the retry', () => {
  const slot = lineSlot(id, key)

  const view = changes()
    .send(editLine('  Round after the discount\nKeep the discount.  '))
    .send(AppMessage.ToggledGitHubPost())
    .send(submitLine)
    .expectExact(lineWrite('Round after the discount\nKeep the discount.'))
    .fail(SendPullRequestChange, new PullRequestError({ reason: 'Refused', detail: 'Locked.' }))

  expect(view.model.drafts[id]?.message.text ?? '').toBe('')

  expect(view.model.pullRequests.page.selection).not.toBeNull()

  view.send(submitLine).expectExact(lineWrite('Round after the discount\nKeep the discount.'))

  expect(view.model.drafts[id]?.message.text ?? '').toBe('')

  view.resolve(SendPullRequestChange, Component.noop)

  expect(view.model.drafts[id]?.message.text).toBe(
    [
      'On `src/totals.ts`, line 14:   Round after the discount',
      'Keep the discount.  ',
      '',
      'This is about the diff of pull request #236 of `acme/app`.',
      'Never push to the default branch. Do not merge any pull request.',
    ].join('\n'),
  )

  expect(view.model.pullRequests.page.texts[slot]).toBeUndefined()
})

test('comments only on GitHub for a layer that is not checked out here', () => {
  const text = 'x'.repeat(60_000)

  const view = changes(environment({ pullRequests: [linked({}, { current: false })] }))
    .send(editLine(text))
    .send(submitLine)
    .expectExact(lineWrite(text))
    .resolve(SendPullRequestChange, Component.noop)

  expect(view.model.drafts[id]?.message.text ?? '').toBe('')

  expect(view.model.pullRequests.page.selection).toBeNull()
})

test('folds a file marked as viewed that was opened by hand and opens it again when picked', () => {
  const path = 'src/totals.ts'

  const view = changes()
    .send(AppMessage.FoldedDiffFiles({ paths: [path], open: true }))
    .send(
      AppMessage.RequestedPullRequestChange({
        id,
        target,
        slot: viewedSlot(key, path),
        change: { _tag: 'View', path, viewed: true },
      }),
    )
    .resolve(SendPullRequestChange, Component.noop)

  const shown = () => [...openFiles(files.files, view.model.pullRequests.page, key)]

  expect(shown()).toEqual([])

  view.send(AppMessage.PickedDiffFile({ path }))

  expect(shown()).toEqual([path])
})

test('restores a file opened by hand when GitHub refuses the viewed mark, unless it was folded since', () => {
  const path = 'src/totals.ts'

  const mark = AppMessage.RequestedPullRequestChange({
    id,
    target,
    slot: viewedSlot(key, path),
    change: { _tag: 'View', path, viewed: true },
  })

  const refused = new PullRequestError({ reason: 'Refused', detail: 'Locked.' })

  const view = changes()
    .send(AppMessage.FoldedDiffFiles({ paths: [path], open: true }))
    .send(mark)
    .fail(SendPullRequestChange, refused)

  expect(view.model.pullRequests.page.folds).toEqual({ [path]: true })

  view
    .send(mark)
    .keepPending(SendPullRequestChange)
    .send(AppMessage.FoldedDiffFiles({ paths: [path], open: false }))
    .fail(SendPullRequestChange, refused)

  expect(view.model.pullRequests.page.folds).toEqual({ [path]: false })
})

const select = (line: number) =>
  AppMessage.SelectedDiffLine({ id, path: 'src/totals.ts', side: 'After', line, extend: true })

test('extends the selected lines from either end', () => {
  const view = changes()

  view.send(select(18)).resolve(HtmlCommand.Focus, { found: true })

  expect(view.model.pullRequests.page.selection).toMatchObject({ from: 14, to: 18 })

  view.send(select(12)).resolve(HtmlCommand.Focus, { found: true })

  expect(view.model.pullRequests.page.selection).toMatchObject({ from: 12, to: 18 })
})

test('keeps the initial of the author under an avatar that loads when it is visible', () => {
  const src = 'https://avatars.githubusercontent.com/u/1?s=40'
  const avatar = Locator.inside(panel, Locator.className('page-avatar'))

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), author: 'ana', avatars: { ana: src } })
    .expect(Locator.inside(avatar, Locator.attr('src', src)))
    .toHaveAttribute('loading', 'lazy')
    .expect(Locator.inside(avatar, Locator.text('A', { exact: true })))
    .toExist()
})

test('shows the logo of a requested team that shares its name with the author', () => {
  const person = 'https://avatars.githubusercontent.com/u/1?s=40'
  const team = 'https://avatars.githubusercontent.com/t/4?s=40'
  const reviews = Locator.inside(panel, HtmlLocator.role('region', { name: 'Reviews' }))

  pageScene()
    .loaded('pullRequestDetail', {
      ...detailOf(),
      author: 'core',
      avatars: { core: person },
      reviewers: [{ name: 'core', state: 'Requested', teamAvatar: team }],
    })
    .expect(Locator.inside(reviews, Locator.attr('src', team)))
    .toExist()
    .expect(Locator.inside(reviews, Locator.attr('src', person)))
    .toBeAbsent()
    .expect(Locator.inside(panel, Locator.attr('src', person)))
    .toExist()
})

test('shows the initial of a team without a logo that shares its name with the author', () => {
  const person = 'https://avatars.githubusercontent.com/u/1?s=40'
  const reviews = Locator.inside(panel, HtmlLocator.role('region', { name: 'Reviews' }))
  const avatar = Locator.inside(reviews, Locator.className('page-avatar'))

  pageScene()
    .loaded('pullRequestDetail', {
      ...detailOf(),
      author: 'core',
      avatars: { core: person },
      reviewers: [{ name: 'core', state: 'Requested', teamAvatar: null }],
    })
    .expect(Locator.inside(avatar, Locator.text('C', { exact: true })))
    .toExist()
    .expect(Locator.inside(reviews, Locator.tag('img')))
    .toBeAbsent()
    .expect(Locator.inside(panel, Locator.attr('src', person)))
    .toExist()
})
