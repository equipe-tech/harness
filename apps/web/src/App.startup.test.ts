import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { CreateThread as Request, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { button } from './projects/components/project-dialog-play.test-utils.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const request: Request = {
  inputId: InputId.make('initial'),
  text: 'Check the release notes',
  project: '/release',
  checkout: { _tag: 'NewWorktree', base: 'main' },
  model: 'sol',
  thinking: 'medium',
  speed: 'standard',
  account: 'work',
}

const thread: ThreadSummary = {
  id: ThreadId.make('starting'),
  title: 'Release notes',
  project: '/release',
  projectName: 'Release',
  provider: 'Codex',
  lastActivityAt: null,
  status: 'Failed',
  starting: true,
}

const pending = HtmlLocator.role('status', { name: 'Pending user message' })
const retry = button('Retry')

test('recovers the submitted prompt from startup and retries only that request without navigating', () => {
  const other = { ...thread, id: ThreadId.make('other'), title: 'Other chat' }
  const detail = threadDetail(thread)

  const scene = HtmlScene.start(AppNoDeps, { selected: thread.id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [thread, other], preview: false })
    .loaded('thread', { ...detail, startup: { request, failure: 'UncommittedChanges' } })
    .expect(pending)
    .toHaveText('Check the release notes')
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(HtmlLocator.role('textbox', { name: 'Message draft' }))
    .toBeAbsent()
    .expect(button('Thread options'))
    .toBeAbsent()
    .expect(button('Archive Release notes'))
    .toBeAbsent()
    .expect(button('Release notes options'))
    .toBeAbsent()
    .click(retry)
    .expectExact(CreateThread)
    .expect(retry)
    .toBeAbsent()

  expect(scene.pending.at(-1)?.command.args).toEqual(request)

  scene
    .keepPending(CreateThread)
    .loaded('thread', { ...detail, status: 'Running', startup: { request } })
    .expect(pending)
    .toHaveText('Check the release notes')
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
    .expect(retry)
    .toBeAbsent()
    .click(button('Other chat'))
    .resolve(RememberThread, undefined)
    .loaded('thread', {
      ...threadDetail(other),
      status: 'Running',
      startup: { request: { ...request, inputId: InputId.make('second'), text: 'Another prompt' } },
    })
    .resolve(CreateThread, thread.id)
    .expectNone()
    .expect(pending)
    .toHaveText('Another prompt')
})
