import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { DiffFiles } from '@harness/contracts/pull-request-detail'
import { HtmlCommand } from 'effect/ui/html'
import { Story } from 'effect/ui/testing'

import { threadDetail, workspaceOf } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { lineSlot } from './workspace/pull-request-page.ts'
import { environment } from './workspace/pull-request.test-utils.ts'

const id = ThreadId.make('alpha')
const runId = RunId.make('run')
const path = 'total.ts'

const thread = threadDetail({
  id,
  project: '/work/app',
  projectName: 'app',
  title: 'Check the total',
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: null,
})

const files: DiffFiles = {
  base: 'HEAD',
  head: null,
  total: 1,
  files: [{ path, state: 'Added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+sum()' }],
}

test('the diff of a run opens alone, takes comments and gives way to all changes', () => {
  const slot = lineSlot(id, runId)

  const view = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspaceOf(thread))
    .loaded('thread', thread)
    .send(
      AppMessage.ReceivedEnvironment({
        id,
        value: environment({ pullRequests: [] }),
        failed: false,
      }),
    )
    .send(AppMessage.OpenedRunChanges({ id, runId }))
    .loaded('runFiles', files)
    .send(AppMessage.SelectedDiffLine({ id, path, side: 'After', line: 1, extend: false }))
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedPageText({ slot, text: 'Round it.' }))
    .send(AppMessage.SubmittedLineComment({ id, newInputId: InputId.make('comment') }))

  expect(view.model.workerPanel).toMatchObject({ open: true, view: 'Changes' })

  expect(view.model.drafts[id]?.message.text).toBe(
    [
      'On `total.ts`, line 1: Round it.',
      '',
      'This is about the changes of one finished run. The files may have changed since.',
      'Never push to the default branch. Do not merge any pull request.',
    ].join('\n'),
  )

  expect(view.model.pullRequests.page.run).toEqual({ owner: id, id, runId })

  view.send(AppMessage.OpenedPullRequestView({ view: 'Changes' }))

  expect(view.model.pullRequests.page.run).toBeNull()
})
