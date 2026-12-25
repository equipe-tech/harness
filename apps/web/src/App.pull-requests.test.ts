import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { PullRequestError } from '@harness/contracts/pull-request'
import type { PullRequestBadge, ThreadEnvironment } from '@harness/contracts/pull-request'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Dialog, DialogEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { escapeMessage } from './app-escape.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { ReturnLinkFocus } from './workspace/components/PullRequestLinkForm.ts'
import { PanelWidth } from './workspace/components/Workers.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import {
  LinkThreadPullRequest,
  ReadyPullRequest,
  RefreshEnvironment,
  SendPullRequestMerge,
  UnlinkThreadPullRequest,
} from './workspace/pull-request-commands.ts'
import { commit, environment, linked } from './workspace/pull-request.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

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

const detail: ThreadDetail = {
  ...summary(id, 'Ship the parser'),
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const badge = (thread: ThreadId, change: Partial<PullRequestBadge> = {}): PullRequestBadge => ({
  id: thread,
  number: 236,
  state: 'Open',
  checks: 'Passing',
  attention: null,
  review: 'None',
  merge: 'Clean',
  failing: 0,
  running: 0,
  passed: 0,
  blocker: null,
  stale: false,
  others: 0,
  ...change,
})

const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

const scene = () =>
  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .loaded('thread', detail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)

const story = () =>
  Story.start(AppNoDeps, { selected: id }).loaded('workspace', workspace).loaded('thread', detail)

const received = (value: ThreadEnvironment | null, thread = id) =>
  AppMessage.ReceivedEnvironment({ id: thread, value, failed: false })

const sidebar = HtmlLocator.role('complementary', { name: 'Workspace' })
const panel = HtmlLocator.role('complementary', { name: 'Environment' })
const section = Locator.inside(panel, HtmlLocator.role('region', { name: 'Pull request' }))

const environmentKey = 'thread-environment:"alpha",0,0'

const opened = () =>
  scene()
    .subscription(
      'pull-request-badges:0',
      AppMessage.ReceivedPullRequestBadges({
        badges: [badge(id, { attention: 'Below', stack: { position: 3, size: 3 } })],
      }),
    )
    .click(
      HtmlLocator.role('button', {
        name: 'Open environment: PR #236, open, 3 of 3 in stack, blocked by a layer below',
      }),
    )
    .expectMount(PanelWidth({ width: 420 }))

test('shows a badge from the stream in the row and the title bar before the panel loads', () => {
  const view = opened()

  view
    .expect(
      Locator.inside(
        sidebar,
        Locator.text('PR #236, open, 3 of 3 in stack, blocked by a layer below'),
      ),
    )
    .toExist()
    .expect(Locator.inside(section, Locator.text('Checking pull requests…')))
    .toExist()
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
    .expect(Locator.inside(panel, Locator.text('1 file')))
    .toExist()
    .expect(Locator.inside(panel, Locator.text('src/parser.ts')))
    .toExist()
    .expect(Locator.inside(panel, Locator.text('2 commits to push')))
    .toExist()
    .expect(Locator.inside(panel, Locator.text('1 commit behind')))
    .toExist()
    .expect(Locator.inside(section, HtmlLocator.role('button', { name: 'Push changes' })))
    .toExist()
})

test('drops the environment of a thread that is not selected', () => {
  const view = story().send(AppMessage.OpenedWorkerOverview())

  view.send(received(environment({ id: other }), other))

  expect(view.model.pullRequests.snapshot).toBeNull()
})

test('keeps the object of an unchanged badge when another one changes', () => {
  const view = story().send(
    AppMessage.ReceivedPullRequestBadges({ badges: [badge(id), badge(other, { number: 7 })] }),
  )

  const before = view.model.pullRequestBadges

  view.send(
    AppMessage.ReceivedPullRequestBadges({
      badges: [badge(id), badge(other, { number: 7, checks: 'Failing' })],
    }),
  )

  expect(view.model.pullRequestBadges[id]).toBe(before[id])
  expect(view.model.pullRequestBadges[other]).not.toBe(before[other])
})

const mergeReady = () => {
  const view = story()

  view.send(AppMessage.OpenedWorkerOverview())

  view.send(received(environment()))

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
    const view = story()

    view.send(AppMessage.OpenedWorkerOverview()).send(received(queued))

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
  const view = story()

  view.send(AppMessage.OpenedWorkerOverview()).send(received(draft))

  view
    .send(AppMessage.RequestedPullRequestReady({ id, pullRequest: 'acme/app#236' }))
    .keepPending(ReadyPullRequest)
    .send(received(environment()))
    .resolve(ReadyPullRequest, Component.noop)
    .send(AppMessage.OpenedMergeDialog({ id, pullRequest: 'acme/app#236' }))

  expect(view.model.pullRequests.merge?.target.number).toBe(236)
})

test('unlinks the pull request once', () => {
  const view = story()

  view.send(AppMessage.OpenedWorkerOverview()).send(received(environment()))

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
    .mounted(ReturnFocus)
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
  const view = HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { ...workspace, preview: true })
    .loaded('thread', detail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(ChipEditor({ value: emptyMessage, readOnly: true, acceptsImages: false }))
    .subscription(
      'pull-request-badges:0',
      AppMessage.ReceivedPullRequestBadges({
        badges: [badge(id)],
      }),
    )
    .click(HtmlLocator.role('button', { name: 'Open environment: PR #236, open' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription(environmentKey, received(environment()))

  view
    .expect(Locator.inside(section, Locator.text('Layer 236')))
    .toExist()
    .expect(Locator.inside(section, HtmlLocator.role('button', { name: 'Merge' })))
    .toBeAbsent()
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
  const view = story()

  view.send(AppMessage.OpenedWorkerOverview()).send(received(failing)).send(asked('Checks'))

  const draft = view.model.drafts[id]

  expect(draft?.sending).toBe(true)
  expect(draft?.submission?.input.inputId).toBe(InputId.make('agent-request'))
  expect(draft?.submission?.input.text).toStartWith('Fix the failing checks of pull request #236')
})

test('appends an agent request once to a draft with text instead of sending it', () => {
  const view = story()

  view.send(AppMessage.OpenedWorkerOverview()).send(received(failing))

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
    .mounted(ReturnFocus)
    .click(Locator.inside(section, HtmlLocator.role('button', { name: 'Merge' })))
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
    .mounted(ReturnFocus)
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
    .mounted(ReturnFocus)
    .click(Locator.inside(section, HtmlLocator.role('button', { name: 'Merge' })))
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
    .mounted(ReturnFocus)
    .click(Locator.inside(section, HtmlLocator.role('button', { name: 'Mark as ready' })))
    .fail(ReadyPullRequest, new PullRequestError({ reason: 'Refused', detail: 'Not ready.' }))
    .expect(Locator.inside(section, HtmlLocator.role('alert')))
    .toHaveText('Not ready.')
    .subscription(environmentKey, received(environment()))
    .click(Locator.inside(section, HtmlLocator.role('button', { name: 'Merge' })))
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
  expect(view.model.pullRequests.notice?.text).toStartWith('A message is still waiting')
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

const primaryButton = HtmlLocator.role('button', { name: 'Fix checks' })

test('shows a sent agent request as pending', () => {
  opened()
    .subscription(environmentKey, received(failing))
    .mounted(ReturnFocus)
    .expect(Locator.inside(section, primaryButton))
    .toBeDisabled(false)
    .click(Locator.inside(section, primaryButton))
    .expect(Locator.inside(section, primaryButton))
    .toBeDisabled()
})

test.each([
  ['New chat', { composing: true }],
  ['another thread', { selected: other }],
])('leaves Escape and thread steps free of a sending merge behind %s', (_name, away) => {
  const view = mergeReady().send(AppMessage.ConfirmedMerge()).keepPending(SendPullRequestMerge)
  const searching = { ...view.model, selected: id, search: '' }

  expect(escapeMessage(searching, undefined)).toBeUndefined()
  expect(escapeMessage({ ...searching, ...away }, undefined)).toEqual(AppMessage.PressedEscape())
})

test('names a required review while the checks still run', () => {
  const pullRequests = [linked({ review: 'Required', checks: 'Pending', merge: 'Blocked' })]
  const view = opened().subscription(environmentKey, received(environment({ pullRequests })))

  view
    .expect(Locator.inside(section, Locator.text('Checks are running')))
    .toExist()
    .expect(Locator.inside(section, Locator.text('Review required')))
    .toExist()
})
