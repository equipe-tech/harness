import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { AppNoDeps, CancelThreadRun, SendThreadInput } from './App.ts'

const id = ThreadId.make('thread-scene')

const thread: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Open',
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
}

const workspace: Workspace = {
  threads: [
    {
      id,
      project: thread.project,
      projectName: thread.projectName,
      title: thread.title,
      provider: thread.provider,
      status: thread.status,
    },
  ],
  preview: false,
}

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

const scene = (detail: ThreadDetail) =>
  HtmlScene.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', detail)

test('sends the draft on Enter and keeps Shift+Enter for a new line', () => {
  const view = scene(thread).type(draft, 'Run the checks.').keydown(draft, 'Enter', { shift: true })

  expect(view.defaultPrevented).toBe(false)

  view.expectIgnored().keydown(draft, 'Enter')

  expect(view.defaultPrevented).toBe(true)

  view.expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: 'Run the checks.' })
})

test('replaces Send with Stop while the thread runs and shows a refused stop', () => {
  const view = scene({ ...thread, execution: 'Running' })

  view
    .expect(HtmlLocator.role('button', { name: 'Send message' }))
    .toHaveCount(0)
    .type(draft, 'Queue this.')
    .keydown(draft, 'Enter')

  expect(view.defaultPrevented).toBe(true)

  view
    .expectNone()
    .click(HtmlLocator.role('button', { name: 'Stop run' }))
    .expectExact(CancelThreadRun)
    .expect(HtmlLocator.role('button', { name: 'Stopping run' }))
    .toBeDisabled()
    .fail(CancelThreadRun, new WorkspaceError({ reason: 'Busy' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('The terminal owns this run. Stop it there.')
})
