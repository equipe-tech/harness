import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { PullRequestError } from '@harness/contracts/pull-request'
import type { PullRequestBadge, ThreadEnvironment } from '@harness/contracts/pull-request'
import { WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Dialog, DialogEvents, Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { escapeMessage } from './app-escape.ts'
import {
  blankEditor,
  sent as sentInput,
  threadDetail,
  threadScene,
} from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { PanelWidth } from './workspace/components/PanelFrame.ts'
import { ReturnLinkFocus } from './workspace/components/PullRequestLinkForm.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import {
  LinkThreadPullRequest,
  ReadyPullRequest,
  RefreshEnvironment,
  SendPullRequestMerge,
  UnlinkThreadPullRequest,
} from './workspace/pull-request-commands.ts'
import { badge, commit, environment, layer, linked } from './workspace/pull-request.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'
import { CopyText } from './workspace/thread-organization.ts'

const id = ThreadId.make('alpha')
const other = ThreadId.make('beta')

const summary = (thread: ThreadId, title: string): ThreadSummary => ({
  id: thread,
  project: '/work/app',
  projectName: 'app',
  title,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

const workspace = {
  threads: [summary(id, 'Ship the parser'), summary(other, 'Tidy the docs')],
  preview: false,
}

const detail = threadDetail(summary(id, 'Ship the parser'))

const badgeOf = (thread: ThreadId, change: Partial<PullRequestBadge> = {}) =>
  badge({ id: thread, ...change })

const scene = () => threadScene(workspace)(detail).expectMount(blankEditor)

const story = () =>
  Story.start(AppNoDeps, { selected: id }).loaded('workspace', workspace).loaded('thread', detail)

const received = (value: ThreadEnvironment | null, thread = id) =>
  AppMessage.ReceivedEnvironment({ id: thread, value, failed: false })

const sidebar = HtmlLocator.role('complementary', { name: 'Workspace' })
const panel = HtmlLocator.role('complementary', { name: 'Environment' })
const section = Locator.inside(panel, HtmlLocator.role('region', { name: 'Pull request' }))

const pullRequestMenu = 'pull-request-menu-acme/app#236'
const openedMenu = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })
const menuItem = (name: string) => HtmlLocator.role('menuitem', { name })

const environmentKey = 'thread-environment:"alpha",0,0'

const opened = () =>
  scene()
    .subscription(
      'pull-request-badges:0',
      AppMessage.ReceivedPullRequestBadges({
        badges: [
          badgeOf(id, {
            status: { kind: 'BlockedBelow', blocker: 227 },
            stack: { position: 3, size: 3 },
          }),
        ],
      }),
    )
    .click(
      HtmlLocator.role('button', {
        name: 'Open environment: PR #236, open, 3 of 3 in stack, blocked by #227',
      }),
    )
    .expectMount(PanelWidth({ width: 420 }))

test('shows a badge from the stream in the row and the title bar before the panel loads', () => {
  const view = opened()

  view
    .expect(
      Locator.inside(sidebar, Locator.text('PR #236, open, 3 of 3 in stack, blocked by #227')),
    )
    .toExist()
    .expect(Locator.inside(section, Locator.text('Checking pull requests…')))
    .toExist()
})

test('marks a queued pull request in the row, the title bar, the overview and the tab', () => {
  const view = scene()
    .subscription(
      'pull-request-badges:0',
      AppMessage.ReceivedPullRequestBadges({
        badges: [badgeOf(id, { status: { kind: 'Queued' } })],
      }),
    )
    .click(
      HtmlLocator.role('button', {
        name: 'Open environment: PR #236, open, in the merge queue',
      }),
    )
    .expectMount(PanelWidth({ width: 420 }))
    .subscription(
      environmentKey,
      received(environment({ pullRequests: [linked({ queue: { position: 2 } })] })),
    )

  const tones = view
    .all(Locator.className('pull-request-state'))
    .map(({ attrs }) => attrs?.['data-tone'])

  expect(tones).toEqual(['Waiting', 'Waiting', 'Waiting', 'Waiting'])
})

test('watches the environment only while the overview of the selected thread is open', () => {
  const view = story()
  const watched = () => view.subscriptions.includes(environmentKey)

  expect(view.subscriptions).toContain('pull-request-badges:0')
  expect(watched()).toBe(false)

  view.send(AppMessage.OpenedWorkerOverview())

  expect(watched()).toBe(true)

  view.send(AppMessage.ClosedWorkerPanel())

  expect(watched()).toBe(false)
})

test('orders the environment sections with the pull request last', () => {
  const view = opened().subscription(environmentKey, received(environment()))
  const sections = view.all(Locator.inside(panel, HtmlLocator.role('region')))

  expect(sections.slice(0, 3).map(({ attrs }) => attrs?.['aria-label'])).toEqual([
    'Location',
    'Changes',
    'Pull request',
  ])
})

test('keeps a changed-file list and the sync state', () => {
  const changes = {
    files: [{ path: 'src/parser.ts', state: 'Modified' as const }],
    total: 1,
    additions: 4,
    deletions: 1,
    published: true,
    ahead: 2,
    behind: 1,
  }

  const view = opened().subscription(environmentKey, received(environment({ changes })))

  view
    .expect(Locator.inside(panel, Locator.text('1 uncommitted file')))
    .toExist()
    .expect(Locator.inside(panel, Locator.text('src/parser.ts')))
    .toExist()
    .expect(Locator.inside(panel, Locator.text('2 commits to push')))
    .toExist()
    .expect(Locator.inside(panel, Locator.text('1 commit behind')))
    .toExist()
    .childEmit(Menu, pullRequestMenu, openedMenu)
    .expect(menuItem('Push changes'))
    .toBeDisabled(false)
})

const stacked = (below: Parameters<typeof layer>[1]) =>
  environment({
    pullRequests: [
      linked({
        stack: {
          source: 'Native',
          base: 'main',
          position: 2,
          layers: [layer(227, below), layer(236)],
        },
      }),
    ],
  })

test('links a native stack and its blocker without a thread to GitHub', () => {
  opened()
    .subscription(environmentKey, received(stacked({})))
    .childEmit(Menu, pullRequestMenu, openedMenu)
    .expect(menuItem('Merge stack on GitHub'))
    .toHaveAttribute('href', 'https://github.com/acme/app/pull/236')
    .subscription(environmentKey, received(stacked({ checks: 'Failing' })))
    .expect(menuItem('Open #227 on GitHub'))
    .toHaveAttribute('href', 'https://github.com/acme/app/pull/227')
})

test('keeps a focused pull request in view when a live update folds it', () => {
  const others = [1, 2, 3, 4, 5, 6].map((number) =>
    linked({ number }, { source: 'Manual', current: false }),
  )

  const row = (number: number) =>
    Locator.inside(
      section,
      HtmlLocator.role('button', { name: new RegExp(`#${number}Layer`, 'u') }),
    )

  opened()
    .subscription(environmentKey, received(environment({ pullRequests: [linked(), ...others] })))
    .expect(row(5))
    .toBeAbsent()
    .click(Locator.inside(section, HtmlLocator.role('button', { name: 'Show 3 more' })))
    .fire(row(5), 'focusin', { within: false })
    .click(Locator.inside(section, HtmlLocator.role('button', { name: 'Show less' })))
    .expect(row(5))
    .toExist()
    .expect(row(6))
    .toBeAbsent()
    .subscription(
      environmentKey,
      received(environment({ pullRequests: [linked(), ...others.slice(1)] })),
    )
    .expect(row(5))
    .toExist()
})

test('drops the environment of a thread that is not selected', () => {
  const view = story().send(AppMessage.OpenedWorkerOverview())

  view.send(received(environment({ id: other }), other))

  expect(view.model.pullRequests.snapshot).toBeNull()
})

test('keeps the object of an unchanged badge when another one changes', () => {
  const view = story().send(
    AppMessage.ReceivedPullRequestBadges({ badges: [badgeOf(id), badgeOf(other, { number: 7 })] }),
  )

  const before = view.model.pullRequestBadges

  view.send(
    AppMessage.ReceivedPullRequestBadges({
      badges: [
        badgeOf(id),
        badgeOf(other, { number: 7, status: { kind: 'ChecksFailing', count: 1 } }),
      ],
    }),
  )

  expect(view.model.pullRequestBadges[id]).toBe(before[id])
  expect(view.model.pullRequestBadges[other]).not.toBe(before[other])
})

const mergeReady = () => {
  const view = overview().send(received(environment()))

  view.send(AppMessage.OpenedMergeDialog({ id, pullRequest: 'acme/app#236' }))

  return view
}

const sent = (head: string) => ({
  id,
  target: { owner: 'acme', name: 'app', number: 236 },
  base: 'main',
  head,
  queued: false,
  method: 'Squash',
})

test('sends one merge for a double activation, with what the dialog shows', () => {
  const view = mergeReady()
    .send(AppMessage.ConfirmedMerge())
    .keepPending(SendPullRequestMerge)
    .send(AppMessage.ConfirmedMerge())

  expect(view.pending.map(({ command }) => command.args)).toEqual([sent(commit('a'))])

  view.resolve(SendPullRequestMerge, 'Merged')

  expect(view.model.pullRequests.merge).toBeNull()
})

test.each(['Blocked', 'Behind'] as const)(
  'adds a %s pull request to the merge queue after one confirmation',
  (merge) => {
    const queued = environment({ pullRequests: [linked({ usesQueue: true, merge })] })
    const view = overview().send(received(queued))

    view
      .send(AppMessage.OpenedMergeDialog({ id, pullRequest: 'acme/app#236' }))
      .send(AppMessage.ConfirmedMerge())

    expect(view.pending.map(({ command }) => command.args)).toEqual([
      {
        id,
        target: { owner: 'acme', name: 'app', number: 236 },
        base: 'main',
        head: commit('a'),
        queued: true,
      },
    ])
  },
)

test('asks to confirm again when the head changes under the dialog', () => {
  const view = mergeReady()

  view.send(received(environment({ pullRequests: [linked({ head: commit('b') })] })))

  view.send(AppMessage.ConfirmedMerge())

  expect(view.pending).toEqual([])
  expect(view.model.pullRequests.merge?.changed).toBe(true)

  view.send(AppMessage.ReviewedMergeChange()).send(AppMessage.ConfirmedMerge())

  expect(view.pending.map(({ command }) => command.args)).toEqual([sent(commit('b'))])
})

const staleMerge = () =>
  mergeReady()
    .send(AppMessage.ConfirmedMerge())
    .fail(SendPullRequestMerge, new PullRequestError({ reason: 'Changed', detail: 'Head moved.' }))

test('keeps the dialog and reloads when GitHub reports that the stack changed', () => {
  const view = staleMerge()

  expect(view.model.pullRequests.merge).toMatchObject({ changed: true, sending: false })
  expect(view.pending.map(({ command }) => command.args)).toEqual([{ id }])
})

const unavailable = new WorkspaceError({ reason: 'Unavailable' })
const reloadFailed = 'Harness or GitHub did not answer. Try again.'

test('shows a failed reload in the dialog, also after a newer head arrived', () => {
  const waiting = staleMerge()
    .keepPending(RefreshEnvironment)
    .send(received(environment({ pullRequests: [linked({ head: commit('b') })] })))
    .fail(RefreshEnvironment, unavailable)

  expect(waiting.model.pullRequests.merge).toMatchObject({
    changed: true,
    head: commit('b'),
    error: reloadFailed,
  })
})

test('ignores a failed reload once the change was reviewed or another merge went stale', () => {
  const reviewed = staleMerge()
    .keepPending(RefreshEnvironment)
    .send(AppMessage.ReviewedMergeChange())
    .fail(RefreshEnvironment, unavailable)

  expect(reviewed.model.pullRequests.merge).toMatchObject({ changed: false, error: null })

  const retried = staleMerge()
    .keepPending(RefreshEnvironment)
    .send(AppMessage.ReviewedMergeChange())
    .send(AppMessage.ConfirmedMerge())
    .fail(SendPullRequestMerge, new PullRequestError({ reason: 'Changed', detail: 'Head moved.' }))
    .keepPending(RefreshEnvironment)
    .fail(RefreshEnvironment, unavailable)

  expect(retried.model.pullRequests.merge?.error).toBe(
    'The pull request changed on GitHub. Reloading it.',
  )

  retried.fail(RefreshEnvironment, unavailable)

  expect(retried.model.pullRequests.merge?.error).toBe(reloadFailed)
})

test('offers Merge when the reply to Mark as ready arrives after the new state', () => {
  const draft = environment({ pullRequests: [linked({ state: 'Draft' })] })
  const view = overview().send(received(draft))

  view
    .send(AppMessage.RequestedPullRequestReady({ id, pullRequest: 'acme/app#236' }))
    .keepPending(ReadyPullRequest)
    .send(received(environment()))
    .resolve(ReadyPullRequest, Component.noop)
    .send(AppMessage.OpenedMergeDialog({ id, pullRequest: 'acme/app#236' }))

  expect(view.model.pullRequests.merge?.target.number).toBe(236)
})

test('unlinks the pull request once', () => {
  const view = overview().send(received(environment()))

  view
    .send(AppMessage.RequestedPullRequestUnlink({ id, pullRequest: 'acme/app#236' }))
    .keepPending(UnlinkThreadPullRequest)
    .send(AppMessage.RequestedPullRequestUnlink({ id, pullRequest: 'acme/app#236' }))

  expect(view.pending.map(({ command }) => command.args)).toEqual([
    { id, target: { owner: 'acme', name: 'app', number: 236 } },
  ])

  view.resolve(UnlinkThreadPullRequest, Component.noop)

  expect(view.model.pullRequests.notice).toEqual({ id, text: 'Unlinked.' })
})

const unlink = AppMessage.RequestedPullRequestUnlink({ id, pullRequest: 'acme/app#236' })
const gone = environment({ pullRequests: [] })

const unlinking = () => {
  const view = overview().send(received(environment())).send(unlink)

  view.keepPending(UnlinkThreadPullRequest)

  return view
}

test('keeps Unlink blocked until the stream removes the pull request', () => {
  const view = unlinking()
    .resolve(UnlinkThreadPullRequest, Component.noop)
    .send(received(environment()))
    .send(unlink)

  expect(view.pending).toEqual([])

  view.send(received(gone)).send(received(environment())).send(unlink)

  expect(view.pending).toHaveLength(1)
})

test('unlinks a pull request linked again when the removal arrived before the reply', () => {
  const view = unlinking()
    .send(received(gone))
    .resolve(UnlinkThreadPullRequest, Component.noop)
    .send(received(environment()))
    .send(unlink)

  expect(view.pending).toHaveLength(1)
})

test('lets a new watch release an unlink that it confirms', () => {
  const view = unlinking()
    .resolve(UnlinkThreadPullRequest, Component.noop)
    .send(AppMessage.StartedEnvironmentWatch({ id }))
    .send(unlink)

  expect(view.pending).toEqual([])

  view.send(received(environment())).send(unlink)

  expect(view.pending).toHaveLength(1)
})

test('sends Mark as ready once while the stream still shows a draft', () => {
  const draft = environment({ pullRequests: [linked({ state: 'Draft' })] })
  const ready = AppMessage.RequestedPullRequestReady({ id, pullRequest: 'acme/app#236' })
  const view = overview().send(received(draft)).send(ready)

  view.resolve(ReadyPullRequest, Component.noop).send(received(draft)).send(ready)

  expect(view.pending).toEqual([])
})

test('offers Merge again when a started merge fails', () => {
  const view = mergeReady().send(AppMessage.ConfirmedMerge())

  view
    .resolve(SendPullRequestMerge, 'Started')
    .send(received(environment({ merge: { number: 236, state: 'Failed' } })))
    .send(AppMessage.OpenedMergeDialog({ id, pullRequest: 'acme/app#236' }))

  expect(view.model.pullRequests.merge?.target.number).toBe(236)
})

test('validates a link inline and keeps the text when linking fails', () => {
  const field = HtmlLocator.role('textbox', { name: 'Pull request to link' })

  const view = opened()
    .subscription(environmentKey, received(environment({ pullRequests: [] })))
    .click(HtmlLocator.role('button', { name: 'Link pull request' }))
    .resolve(HtmlCommand.Focus, { found: true })
    .mounted(ReturnLinkFocus)
    .type(field, 'main')
    .keydown(field, 'Enter')

  view
    .expect(
      Locator.inside(
        section,
        Locator.text('Enter a number, owner/repo#number or a pull request URL.'),
      ),
    )
    .toExist()
    .type(field, 'other/tool#7')
    .keydown(field, 'Enter')
    .fail(
      LinkThreadPullRequest,
      new PullRequestError({ reason: 'Refused', detail: 'No such pull request.' }),
    )
    .expect(Locator.inside(section, Locator.text('No such pull request.')))
    .toExist()
    .expect(field)
    .toHaveValue('other/tool#7')
    .keydown(field, 'Escape')
    .expect(field)
    .toBeAbsent()
})

test('links another pull request when one is already linked', () => {
  const field = HtmlLocator.role('textbox', { name: 'Pull request to link' })

  opened()
    .subscription(environmentKey, received(environment()))
    .click(HtmlLocator.role('button', { name: 'Link another pull request' }))
    .resolve(HtmlCommand.Focus, { found: true })
    .mounted(ReturnLinkFocus)
    .type(field, 'other/tool#7')
    .keydown(field, 'Enter')
    .resolve(LinkThreadPullRequest, Component.noop)
    .expect(Locator.inside(section, Locator.text('Pull request linked.')))
    .toExist()
    .expect(field)
    .toBeAbsent()
})

test('leaves out pull requests and changes on a server without them', () => {
  const view = opened().subscription(environmentKey, received(null))

  view
    .expect(Locator.inside(panel, HtmlLocator.role('region', { name: 'Location' })))
    .toExist()
    .expect(section)
    .toBeAbsent()
})

test('reads but offers no write in a preview workspace', () => {
  const view = threadScene({ ...workspace, preview: true })(detail)
    .expectMount(ChipEditor({ value: emptyMessage, readOnly: true, acceptsImages: false }))
    .subscription(
      'pull-request-badges:0',
      AppMessage.ReceivedPullRequestBadges({
        badges: [badgeOf(id)],
      }),
    )
    .click(HtmlLocator.role('button', { name: 'Open environment: PR #236, open, ready' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription(environmentKey, received(failing))

  view
    .expect(Locator.inside(section, Locator.text('Layer 236')))
    .toExist()
    .expect(primaryButton)
    .toBeAbsent()
})

test('shows a check that ran for more than an hour in hours and minutes', () => {
  const checkRuns = [{ name: 'build', state: 'Passing', url: null, seconds: 3723 }] as const

  opened()
    .subscription(environmentKey, received(environment({ pullRequests: [linked({ checkRuns })] })))
    .expect(Locator.inside(section, Locator.className('check-duration')))
    .toHaveText('1h 2m')
})

const asked = (action: 'Checks' | 'Create') =>
  AppMessage.RequestedAgentAction({
    id,
    pullRequest: action === 'Create' ? null : 'acme/app#236',
    action,
    newInputId: InputId.make('agent-request'),
  })

const failing = environment({ pullRequests: [linked({ checks: 'Failing' })] })

test('submits an agent request like a typed message when the thread is idle and empty', () => {
  const view = overview().send(received(failing)).send(asked('Checks'))

  const draft = view.model.drafts[id]

  expect(draft?.sending).toBe(true)
  expect(draft?.submission?.input.inputId).toBe(InputId.make('agent-request'))
  expect(draft?.submission?.input.text).toStartWith('Fix the failing checks of pull request #236')
})

test('deleting a thread drops its pending agent request but desktop close waits for the clear', () => {
  const view = overview()
    .send(received(failing))
    .send(asked('Checks'))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .resolve(FocusComposer, Component.noop)
    .keepPending(SaveDraft)
    .send(AppMessage.DeletedThread({ id, worktree: WorktreeOutcome.cases.None.make({}) }))
    .send(AppMessage.RequestedDraftFlush())
    .resolve(SaveDraft, Component.noop)
    .expectExact(SaveDraft)

  expect(view.model.pullRequests.deliveries[id]).toBeUndefined()

  view.fail(SaveDraft, 'Unsaved').emitted({ _tag: 'FlushedDrafts', saved: false }).expectNone()
})

test('appends an agent request once to a draft with text instead of sending it', () => {
  const view = overview().send(received(failing))

  view.send(
    AppMessage.EditedDraft({ id, message: { text: 'Also mind', mentions: [] }, caret: null }),
  )

  view
    .send(asked('Checks'))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .resolve(FocusComposer, Component.noop)
    .send(asked('Checks'))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .resolve(FocusComposer, Component.noop)

  const draft = view.model.drafts[id]

  expect(draft?.sending).toBe(false)
  expect(view.model.pullRequests.notice).toEqual({ id, text: 'Added to the message draft.' })
  expect(draft?.message.text).toStartWith('Also mind\n\nFix the failing checks')
  expect(draft?.message.text.match(/Fix the failing checks/gu)).toHaveLength(1)
})

const overview = () => {
  const view = story()

  view.send(AppMessage.OpenedWorkerOverview())

  return view
}

test.each([
  ['agent request', asked('Checks')],
  ['Mark as ready', AppMessage.RequestedPullRequestReady({ id, pullRequest: 'acme/app#236' })],
])('sends no %s from a snapshot of an earlier watch', (_name, request) => {
  const saved = environment({ pullRequests: [linked({ state: 'Draft', checks: 'Failing' })] })
  const view = overview().send(received(saved))

  view.send(AppMessage.StartedEnvironmentWatch({ id })).send(request)

  expect(view.pending).toEqual([])
  expect(view.model.drafts[id]).toBeUndefined()
})

test('confirms a merge only with a snapshot of the present watch', () => {
  const view = mergeReady().send(AppMessage.StartedEnvironmentWatch({ id }))

  view.send(AppMessage.ConfirmedMerge())

  expect(view.pending).toEqual([])

  view.send(received(environment())).send(AppMessage.ConfirmedMerge())

  expect(view.pending.map(({ command }) => command.args)).toEqual([sent(commit('a'))])
})

test('disables the merge confirmation until the present watch answers', () => {
  const confirm = Locator.inside(
    HtmlLocator.role('alertdialog'),
    HtmlLocator.role('button', { name: 'Merge' }),
  )

  opened()
    .subscription(environmentKey, received(environment()))
    .childEmit(Menu, pullRequestMenu, openedMenu)
    .expect(menuItem('Merge'))
    .toBeDisabled(false)
    .childEmit(Menu, pullRequestMenu, MenuEvents.Picked({ value: 'Merge' }))
    .subscription(environmentKey, AppMessage.StartedEnvironmentWatch({ id }))
    .expect(confirm)
    .toBeDisabled()
    .subscription(environmentKey, received(environment()))
    .click(confirm)
    .keepPending(SendPullRequestMerge)
})

test('refuses an agent action for the pull request of another branch', () => {
  const view = overview().send(
    received(environment({ pullRequests: [linked({ checks: 'Failing' }, { current: false })] })),
  )

  view.send(asked('Checks'))

  expect(view.pending).toEqual([])
  expect(view.model.drafts[id]).toBeUndefined()
})

const changes = {
  files: [],
  total: 0,
  additions: 0,
  deletions: 0,
  published: true,
  ahead: 0,
  behind: 0,
}

test('shows the commits of a branch that was never published', () => {
  const unpublished = { ...changes, published: false, ahead: 2 }

  opened()
    .subscription(environmentKey, received(environment({ changes: unpublished, pullRequests: [] })))
    .expect(Locator.inside(panel, Locator.text('2 commits to push')))
    .toExist()
    .expect(Locator.inside(section, HtmlLocator.role('button', { name: 'Create pull request' })))
    .toExist()
})

test.each([
  [1, 0],
  [0, 2],
])('warns before a merge about %d changed files and %d unpushed commits', (total, ahead) => {
  opened()
    .subscription(environmentKey, received(environment({ changes: { ...changes, total, ahead } })))
    .subscription(environmentKey, AppMessage.OpenedMergeDialog({ id, pullRequest: 'acme/app#236' }))
    .expect(Locator.text('This checkout has work that is not in the pull request.'))
    .toExist()
})

const openMenu = AppMessage.ChangedPullRequestMenu({
  id,
  pullRequest: 'acme/app#236',
  open: true,
})

test.each([
  ['New chat', AppMessage.StartedChat({})],
  ['a thread switch', AppMessage.PickedThread({ id: other })],
  ['closing the panel', AppMessage.ClosedWorkerPanel()],
  ['its pull request going away', received(environment({ pullRequests: [] }))],
])('closes the open pull request menu on %s', (_name, message) => {
  const view = overview().send(received(environment())).send(openMenu)

  view.send(message)

  expect(view.model.pullRequests.menu).toBeNull()
})

test('drops an unconfirmed merge prompt on a thread switch', () => {
  const view = mergeReady()

  view.send(AppMessage.PickedThread({ id: other }))

  expect(view.model.pullRequests.merge).toBeNull()
})

test('keeps a sending merge across a thread switch until its answer arrives', () => {
  const view = mergeReady().send(AppMessage.ConfirmedMerge()).keepPending(SendPullRequestMerge)

  view.send(AppMessage.PickedThread({ id: other }))

  expect(view.model.pullRequests.merge?.sending).toBe(true)

  view.resolve(SendPullRequestMerge, 'Merged')

  expect(view.model.pullRequests.merge).toBeNull()
})

test('closes a sending merge dialog only while the connection is lost', () => {
  const view = mergeReady().send(AppMessage.ConfirmedMerge()).keepPending(SendPullRequestMerge)

  view.send(AppMessage.ClosedMergeDialog())

  expect(view.model.pullRequests.merge?.sending).toBe(true)

  view
    .loaded('workspace', { ...workspace, reconnecting: true })
    .send(AppMessage.ClosedMergeDialog())

  expect(view.model.pullRequests.merge).toBeNull()

  view.resolve(SendPullRequestMerge, 'Merged')

  expect(view.model.pullRequests.notice).toEqual({ id, text: 'Merged.' })
})

test('cancels a sending merge from the dialog once the connection is lost', () => {
  const dialog = HtmlLocator.role('alertdialog')
  const cancel = Locator.inside(dialog, HtmlLocator.role('button', { name: 'Cancel' }))
  const pressedCancel = DialogEvents.RequestedClose({ reason: 'close-press' })

  opened()
    .subscription(environmentKey, received(environment()))
    .childEmit(Menu, pullRequestMenu, openedMenu)
    .expect(menuItem('Merge'))
    .toBeDisabled(false)
    .childEmit(Menu, pullRequestMenu, MenuEvents.Picked({ value: 'Merge' }))
    .click(Locator.inside(dialog, HtmlLocator.role('button', { name: 'Merge' })))
    .keepPending(SendPullRequestMerge)
    .expect(cancel)
    .toBeDisabled()
    .childEmit(Dialog, 'pull-request-merge', pressedCancel)
    .expect(dialog)
    .toExist()
    .loaded('workspace', { ...workspace, reconnecting: true })
    .expect(cancel)
    .toBeDisabled(false)
    .childEmit(Dialog, 'pull-request-merge', pressedCancel)
    .expect(dialog)
    .toHaveCount(0)
})

test('shows the failure of a dismissed merge instead of an older Mark as ready failure', () => {
  const draft = environment({ pullRequests: [linked({ state: 'Draft' })] })
  const dialog = HtmlLocator.role('alertdialog')

  opened()
    .subscription(environmentKey, received(draft))
    .childEmit(Menu, pullRequestMenu, openedMenu)
    .expect(menuItem('Mark as ready'))
    .toBeDisabled(false)
    .childEmit(Menu, pullRequestMenu, MenuEvents.Picked({ value: 'Mark as ready' }))
    .fail(ReadyPullRequest, new PullRequestError({ reason: 'Refused', detail: 'Not ready.' }))
    .expect(Locator.inside(section, HtmlLocator.role('alert')))
    .toHaveText('Not ready.')
    .subscription(environmentKey, received(environment()))
    .childEmit(Menu, pullRequestMenu, openedMenu)
    .expect(menuItem('Merge'))
    .toBeDisabled(false)
    .childEmit(Menu, pullRequestMenu, MenuEvents.Picked({ value: 'Merge' }))
    .click(Locator.inside(dialog, HtmlLocator.role('button', { name: 'Merge' })))
    .keepPending(SendPullRequestMerge)
    .loaded('workspace', { ...workspace, reconnecting: true })
    .childEmit(Dialog, 'pull-request-merge', DialogEvents.RequestedClose({ reason: 'close-press' }))
    .fail(SendPullRequestMerge, new PullRequestError({ reason: 'Refused', detail: 'Conflict.' }))
    .expect(Locator.inside(section, HtmlLocator.role('alert')))
    .toHaveText('Conflict.')
})

test('ignores a focus request for a thread that is no longer selected', () => {
  const view = story()

  view.send(AppMessage.RequestedComposerFocus({ id: other }))

  expect(view.pending).toEqual([])
})

test('adds no second copy between the acceptance of a request and its echo', () => {
  const view = overview().send(received(failing))

  view
    .send(asked('Checks'))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .resolve(FocusComposer, Component.noop)
    .resolve(SaveDraft, Component.noop)
    .resolve(SendThreadInput, InputId.make('agent-request'))

  const accepted = view.model.drafts[id]

  view.keepPending(SaveDraft).send(asked('Checks'))

  expect(accepted?.awaitingEcho).not.toBeNull()
  expect(view.model.drafts[id]).toBe(accepted)
})

test('leaves a message that waits for the connection untouched', () => {
  const view = overview().send(received(failing))

  view
    .loaded('workspace', { ...workspace, reconnectGeneration: 1, reconnecting: true })
    .send(AppMessage.EditedDraft({ id, message: { text: 'Later', mentions: [] }, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('queued') }))
    .resolve(SaveDraft, Component.noop)
    .send(asked('Checks'))

  expect(view.model.drafts[id]?.message.text).toBe('Later')

  expect(view.model.pullRequests.notice).toEqual({
    id,
    text: expect.stringMatching(/^A message is still waiting/u),
  })
})

const linkOpened = () => {
  const view = overview().send(received(environment({ pullRequests: [] })))

  view.send(AppMessage.OpenedLinkForm({ id }))

  return view
}

test('focuses the link field when the user opens it, not when the panel returns', () => {
  const view = linkOpened()

  expect(view.pending.map(({ command }) => command.name)).toEqual(['HtmlCommand.focus'])

  view
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.ClosedWorkerPanel())
    .send(AppMessage.OpenedWorkerOverview())

  expect(view.pending).toEqual([])
  expect(view.model.pullRequests.links[id]).toBeDefined()
})

test('keeps the link error of one thread while the form opens on another', () => {
  const view = linkOpened()

  view
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedPullRequestLink({ id, text: 'other/tool#7' }))
    .send(AppMessage.SubmittedPullRequestLink({ id }))
    .keepPending(LinkThreadPullRequest)
    .send(AppMessage.PickedThread({ id: other }))
    .keepPending(RememberThread)
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.OpenedLinkForm({ id: other }))
    .resolve(HtmlCommand.Focus, { found: true })
    .fail(LinkThreadPullRequest, new PullRequestError({ reason: 'Refused', detail: 'Not found.' }))

  expect(view.model.pullRequests.links[id]).toEqual({
    text: 'other/tool#7',
    error: 'Not found.',
    submission: null,
  })
})

const resubmitted = () => {
  const view = linkOpened()

  view
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedPullRequestLink({ id, text: 'other/tool#7' }))
    .send(AppMessage.SubmittedPullRequestLink({ id }))
    .keepPending(LinkThreadPullRequest)
    .send(AppMessage.CancelledPullRequestLink({ id }))
    .send(AppMessage.OpenedLinkForm({ id }))
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedPullRequestLink({ id, text: 'other/tool#8' }))
    .send(AppMessage.SubmittedPullRequestLink({ id }))
    .keepPending(LinkThreadPullRequest)

  return view
}

const pendingSecond = { text: 'other/tool#8', error: null, submission: 2 }

test('keeps the reply of a cancelled link out of the next submission', () => {
  const view = resubmitted()

  view.fail(
    LinkThreadPullRequest,
    new PullRequestError({ reason: 'Refused', detail: 'Not found.' }),
  )

  expect(view.model.pullRequests.links[id]).toEqual(pendingSecond)
})

test('reports a late link of a cancelled submission without closing the next one', () => {
  const view = resubmitted()

  view.resolve(LinkThreadPullRequest, Component.noop)

  expect(view.model.pullRequests.links[id]).toEqual(pendingSecond)
  expect(view.model.pullRequests.notice).toEqual({ id, text: 'Pull request linked.' })
})

const primaryButton = Locator.inside(section, HtmlLocator.role('button', { name: 'Fix' }))
const agentNotice = Locator.inside(section, HtmlLocator.role('status'))

const fixingChecks = () =>
  opened()
    .subscription(environmentKey, received(failing))
    .mounted(ReturnFocus)
    .expect(primaryButton)
    .toBeDisabled(false)
    .click(primaryButton)
    .expect(primaryButton)
    .toBeDisabled()
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .resolve(FocusComposer, Component.noop)
    .expectExact(SaveDraft)

test('reports a check request as sent only after the matching receipt', () => {
  const view = fixingChecks()
    .expect(agentNotice)
    .toHaveText('Sending to the agent…')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
    .expect(agentNotice)
    .toHaveText('Sending to the agent…')

  view
    .resolve(SendThreadInput, sentInput(view).inputId)
    .expect(agentNotice)
    .toHaveText('Sent to the agent.')
    .expect(primaryButton)
    .toBeDisabled()
})

test('keeps link feedback and confirms the check request that was sending during the copy', () => {
  const view = fixingChecks().resolve(SaveDraft, Component.noop)
  const { inputId } = sentInput(view)

  view
    .keepPending(SendThreadInput)
    .childEmit(Menu, 'pull-request-menu-acme/app#236', { _tag: 'Picked', value: 'copy' })
    .resolve(CopyText, Component.noop)
    .expect(agentNotice)
    .toHaveText('Link copied. Sending to the agent…')
    .resolve(SendThreadInput, inputId)
    .expect(agentNotice)
    .toHaveText('Link copied. Sent to the agent.')
})

test('does not repeat an earlier confirmation for a different request refused before the echo', () => {
  const view = fixingChecks().resolve(SaveDraft, Component.noop)

  view
    .resolve(SendThreadInput, sentInput(view).inputId)
    .resolve(SaveDraft, Component.noop)
    .subscription(
      environmentKey,
      received(environment({ pullRequests: [linked({ merge: 'Conflict' })] })),
    )
    .click(primaryButton)
    .expectNone()
    .expect(agentNotice)
    .toHaveText('A message is still waiting to be delivered. Try again after it is sent.')
})

test('keeps an unsaved check request editable without reporting delivery', () => {
  const view = fixingChecks()
    .fail(SaveDraft, 'Unsaved')
    .expectNone()
    .expect(agentNotice)
    .toHaveText('Could not confirm delivery.')
    .expect(primaryButton)
    .toBeDisabled(false)
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
    .expectExact(SaveDraft)

  expect(view.pending[0]?.command.args).toMatchObject({
    thread: id,
    message: { text: expect.stringContaining('Fix the failing checks of pull request #236') },
  })
})

test('leaves a check request pending when the server returns another input ID', () => {
  const view = fixingChecks().resolve(SaveDraft, Component.noop)
  const input = sentInput(view)

  view
    .resolve(SendThreadInput, InputId.make('unrelated'))
    .expectNone()
    .expect(agentNotice)
    .toHaveText('Waiting for delivery.')
    .expect(primaryButton)
    .toBeDisabled()
    .click(HtmlLocator.role('button', { name: 'Retry pending message' }))
    .expectExact(SendThreadInput)
    .expect(agentNotice)
    .toHaveText('Sending to the agent…')

  expect(sentInput(view)).toEqual(input)

  view.resolve(SendThreadInput, input.inputId).expect(agentNotice).toHaveText('Sent to the agent.')
})

test('a replacement message cannot confirm a rejected check request', () => {
  const view = fixingChecks()
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, new WorkspaceError({ reason: 'InvalidInput' }))
    .resolve(SaveDraft, Component.noop)
    .expect(agentNotice)
    .toHaveText('Could not confirm delivery.')
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: 'Check the dates instead', mentions: [] },
      caret: null,
    })
    .keydown(HtmlLocator.role('textbox', { name: 'Message draft' }), 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(sentInput(view).text).toBe('Check the dates instead')

  view.resolve(SendThreadInput, sentInput(view).inputId).expect(agentNotice).toHaveText('')
})

test.each([
  ['New chat', { composing: true }],
  ['another thread', { selected: other }],
])('leaves Escape and thread steps free of a sending merge behind %s', (_name, away) => {
  const view = mergeReady().send(AppMessage.ConfirmedMerge()).keepPending(SendPullRequestMerge)

  const selecting = {
    ...view.model,
    selected: id,
    selection: {
      project: '/work/harness',
      expectedMemberships: [{ thread: other, group: null }],
      anchor: other,
    },
  }

  expect(escapeMessage(selecting, undefined)).toBeUndefined()
  expect(escapeMessage({ ...selecting, ...away }, undefined)).toEqual(AppMessage.PressedEscape())
})

test('names a required review while the checks still run', () => {
  const pullRequests = [linked({ review: 'Required', checks: 'Pending', merge: 'Blocked' })]
  const view = opened().subscription(environmentKey, received(environment({ pullRequests })))

  view
    .expect(Locator.inside(section, Locator.text('Checks running')))
    .toExist()
    .expect(Locator.inside(section, Locator.text('Review required')))
    .toExist()
})

test('leads the card with the status that every other view shows', () => {
  const pullRequests = [linked({ merge: 'Behind', usesQueue: true, queue: { position: 2 } })]

  opened()
    .subscription(environmentKey, received(environment({ pullRequests })))
    .expect(
      Locator.inside(
        section,
        Locator.and(
          Locator.attr('data-tone', 'Waiting'),
          Locator.text('In the merge queue', { exact: false }),
        ),
      ),
    )
    .toExist()
    .expect(Locator.inside(section, Locator.text('Behind main')))
    .toExist()
})
