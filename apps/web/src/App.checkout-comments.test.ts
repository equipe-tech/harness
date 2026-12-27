import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { DiffFiles } from '@harness/contracts/pull-request-detail'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { Story } from 'effect/ui/testing'

import { threadDetail, workspaceOf } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SendPullRequestChange } from './workspace/pull-request-commands.ts'
import { lineSlot } from './workspace/pull-request-page.ts'
import {
  commit,
  environment,
  linked,
  pullRequestDetail,
} from './workspace/pull-request.test-utils.ts'

const id = ThreadId.make('alpha')
const path = 'total.ts'
const slot = lineSlot(id, undefined)

const thread = threadDetail({
  id,
  project: '/work/app',
  projectName: 'app',
  title: 'Check the total',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
})

const files: DiffFiles = {
  base: 'main',
  head: null,
  total: 1,
  files: [{ path, state: 'Added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+sum()' }],
}

const changes = () =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspaceOf(thread))
    .loaded('thread', thread)
    .send(AppMessage.OpenedPullRequestView({ view: 'Changes' }))

const local = AppMessage.ReceivedEnvironment({
  id,
  value: environment({ pullRequests: [] }),
  failed: false,
})

const select = AppMessage.SelectedDiffLine({ id, path, side: 'After', line: 1, extend: false })
const submit = AppMessage.SubmittedLineComment({ id, newInputId: InputId.make('first') })

test('sends the complete local comment only after selecting the updated patch', () => {
  const text = '  Check the sum.\nKeep the discount.  '

  const view = changes()
    .send(local)
    .loaded('checkoutFiles', files)
    .send(select)
    .resolve(HtmlCommand.Focus, { found: true })
    .loaded('checkoutFiles', {
      ...files,
      files: [
        {
          path,
          state: 'Added',
          additions: 2,
          deletions: 0,
          patch: '@@ -0,0 +1,2 @@\n+tax()\n+sum()',
        },
      ],
    })
    .send(AppMessage.EditedPageText({ slot, text }))
    .send(submit)

  expect(view.model.drafts[id]?.message.text ?? '').toBe('')
  expect(view.model.pullRequests.page.texts[slot]).toBe(text)

  view
    .send(AppMessage.SelectedDiffLine({ id, path, side: 'After', line: 2, extend: true }))
    .resolve(HtmlCommand.Focus, { found: true })
    .send(submit)

  expect(view.model.drafts[id]?.message.text).toBe(
    [
      'On `total.ts`, line 2:   Check the sum.',
      'Keep the discount.  ',
      '',
      'This is about the local changes of this checkout.',
      'Never push to the default branch. Do not merge any pull request.',
    ].join('\n'),
  )

  expect(view.model.pullRequests.page.texts[slot]).toBeUndefined()
  expect(view.model.pullRequests.page.selection).toBeNull()
  expect(view.model.pullRequests.page.selectedPatch).toBeNull()
})

test('cancelling a refused local comment drops the failure and patch but keeps the draft', () => {
  const text = 'x'.repeat(9950)

  const view = changes()
    .send(local)
    .loaded('checkoutFiles', files)
    .send(select)
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedPageText({ slot, text }))
    .send(submit)

  expect(view.model.pullRequests.page.changes).toMatchObject([{ slot, status: 'Failed' }])

  view.send(AppMessage.ClearedDiffSelection())

  expect(view.model.pullRequests.page.changes).toEqual([])
  expect(view.model.pullRequests.page.selection).toBeNull()
  expect(view.model.pullRequests.page.selectedPatch).toBeNull()
  expect(view.model.pullRequests.page.texts[slot]).toBe(text)
})

test('a late GitHub confirmation leaves the new local selection and comment intact', () => {
  const posted = lineSlot(id, 'acme/app#236')

  const view = changes()
    .send(AppMessage.ReceivedEnvironment({ id, value: environment(), failed: false }))
    .loaded('pullRequestDetail', pullRequestDetail(linked()))
    .loaded('diffFiles', { ...files, head: commit('a') })
    .send(select)
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedPageText({ slot: posted, text: 'Review this sum.' }))
    .send(AppMessage.ToggledGitHubPost())
    .send(submit)
    .keepPending(SendPullRequestChange)
    .send(local)
    .loaded('checkoutFiles', files)
    .send(select)
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedPageText({ slot, text: 'Check local rounding.' }))
    .resolve(SendPullRequestChange, Component.noop)

  expect(view.model.pullRequests.page.texts[posted]).toBeUndefined()
  expect(view.model.pullRequests.page.texts[slot]).toBe('Check local rounding.')
  expect(view.model.drafts[id]?.message.text).toContain('Review this sum.')

  view.send(AppMessage.SubmittedLineComment({ id, newInputId: InputId.make('second') }))

  expect(view.model.drafts[id]?.message.text).toContain(
    'On `total.ts`, line 1: Check local rounding.',
  )
})
