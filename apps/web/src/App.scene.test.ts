import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { AppNoDeps } from './App.ts'
import {
  CancelThreadRun,
  SendThreadInput,
  UploadAttachments,
} from './workspace/components/Composer.ts'

const id = ThreadId.make('thread-scene')
const runId = RunId.make('run-scene')

const thread: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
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
      lastActivityAt: thread.lastActivityAt,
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

test('keeps Enter for the input method while it composes', () => {
  const view = scene(thread).type(draft, 'にほん').keydown(draft, 'Enter', { composing: true })

  expect(view.defaultPrevented).toBe(false)

  view.expectIgnored()
})

test('replaces Send with Stop while the thread runs', () => {
  const view = scene({ ...thread, status: 'Running', runId })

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

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })

  view.expect(HtmlLocator.role('button', { name: 'Stopping run' })).toBeDisabled()
})

test('offers Stop and Send for a failed run that is still open', () => {
  scene({ ...thread, status: 'Failed', runId })
    .expect(HtmlLocator.role('button', { name: 'Stop run' }))
    .toBeDisabled(false)
    .type(draft, 'Try again.')
    .expect(HtmlLocator.role('button', { name: 'Send message' }))
    .toBeDisabled(false)
})

test('shows the latest Stop failure only while its run is open', () => {
  const view = scene(thread)
    .type(draft, 'Start the run.')
    .keydown(draft, 'Enter')
    .expectExact(SendThreadInput)
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not confirm the send. Try again to check the same message.')
    .loaded('thread', { ...thread, status: 'Running', runId })
    .click(HtmlLocator.role('button', { name: 'Stop run' }))
    .expectExact(CancelThreadRun)
    .fail(CancelThreadRun, new WorkspaceError({ reason: 'Busy' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Another process is changing this run. Try again in a moment.')
    .loaded('thread', thread)

  view.expect(HtmlLocator.role('alert')).toHaveCount(0)
})

test('tells the user to select the images again when their upload fails', () => {
  scene({ ...thread, imageInput: true })
    .change(HtmlLocator.label('Add attachment'), { files: [new File(['image'], 'image.png')] })
    .expectExact(UploadAttachments)
    .fail(UploadAttachments, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not upload the images. Select them again to retry.')
})
