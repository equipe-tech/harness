import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { PullRequestError } from '@harness/contracts/pull-request'
import type { PullRequest } from '@harness/contracts/pull-request'
import type { DiffFiles } from '@harness/contracts/pull-request-detail'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { PanelWidth } from './workspace/components/Workers.ts'
import { openFiles } from './workspace/diff-files.ts'
import { SendPullRequestChange } from './workspace/pull-request-commands.ts'
import { commentSlot, lineSlot, viewedSlot } from './workspace/pull-request-page.ts'
import {
  badge,
  commit,
  environment,
  layer,
  linked,
  pullRequestDetail,
} from './workspace/pull-request.test-utils.ts'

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
    .send(
      AppMessage.SelectedDiffLine({
        id,
        path: 'src/totals.ts',
        side: 'After',
        line: 14,
        extend: false,
      }),
    )
    .resolve(HtmlCommand.Focus, { found: true })

  return view
}

const panel = HtmlLocator.role('complementary', { name: 'Environment' })

const pageScene = () =>
  threadScene(workspace)(thread)
    .expectMount(blankEditor)
    .subscription(
      'pull-request-badges:0',
      AppMessage.ReceivedPullRequestBadges({
        badges: [badge({ review: 'Approved', passed: 3 })],
      }),
    )
    .click(HtmlLocator.role('button', { name: 'Open pull request #236: 3 checks passed' }))
    .expectMount(PanelWidth({ width: 420 }))
    .subscription('thread-environment:"alpha",0,0', received())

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

test.each([
  [1, 'and 1 more reply'],
  [2, 'and 2 more replies'],
])('labels a count of %d omitted thread replies', (omitted, note) => {
  const conversation = {
    _tag: 'Conversation' as const,
    id: 'PRRT_1',
    path: 'src/totals.ts',
    line: 14,
    resolved: false,
    outdated: false,
    comments: [{ id: 'c', author: 'ayla', body: 'round before?', at: 0 }] as const,
    omitted,
    at: 0,
  }

  pageScene()
    .loaded('pullRequestDetail', { ...detailOf(), activity: [conversation] })
    .expect(Locator.inside(panel, Locator.text(note, { exact: true })))
    .toExist()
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

test('asks the agent to fix one failing check and ignores a check that passed', () => {
  const checkRuns = [
    { name: 'lint', state: 'Failing', url: 'https://ci.test/lint' },
    { name: 'build', state: 'Passing', url: null },
  ] as const

  const view = page().send(received(environment({ pullRequests: [linked({ checkRuns })] })))
  const draft = () => view.model.drafts[id]?.message.text ?? ''

  view.send(AppMessage.RequestedCheckFix({ id, check: 'build', newInputId }))

  expect(draft()).toBe('')

  view.send(AppMessage.RequestedCheckFix({ id, check: 'lint', newInputId }))

  expect(draft()).toStartWith('Fix the failing check `lint` of pull request #236')

  expect(draft()).toContain('Its log: https://ci.test/lint\n')
})

test('sends a line comment to the agent without a GitHub post', () => {
  const slot = lineSlot(id, key)

  const view = changes()
    .send(AppMessage.EditedPageText({ slot, text: 'Round after the discount' }))
    .send(AppMessage.SubmittedLineComment({ id, newInputId }))

  const text = view.model.drafts[id]?.message.text

  expect(text).toStartWith('On `src/totals.ts`, line 14: Round after the discount')

  expect(view.pending.some(({ command }) => command.name === SendPullRequestChange.name)).toBe(
    false,
  )

  expect(view.model.pullRequests.page.selection).toBeNull()

  expect(view.model.workerPanel).toMatchObject({ open: true, view: 'Changes' })
})

test('posts on GitHub first, so a refused post reaches the agent only after the retry', () => {
  const slot = lineSlot(id, key)
  const submit = AppMessage.SubmittedLineComment({ id, newInputId })

  const view = changes()
    .send(AppMessage.EditedPageText({ slot, text: 'Round after the discount' }))
    .send(AppMessage.ToggledGitHubPost())
    .send(submit)
    .fail(SendPullRequestChange, new PullRequestError({ reason: 'Refused', detail: 'Locked.' }))

  expect(view.model.drafts[id]?.message.text ?? '').toBe('')

  expect(view.model.pullRequests.page.selection).not.toBeNull()

  view.send(submit).resolve(SendPullRequestChange, Component.noop)

  expect(view.model.drafts[id]?.message.text).toContain('Round after the discount')

  expect(view.model.pullRequests.page.texts[slot]).toBeUndefined()
})

test('comments only on GitHub for a layer that is not checked out here', () => {
  const slot = lineSlot(id, key)

  const view = changes(environment({ pullRequests: [linked({}, { current: false })] }))
    .send(AppMessage.EditedPageText({ slot, text: 'Rename this' }))
    .send(AppMessage.SubmittedLineComment({ id, newInputId }))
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
