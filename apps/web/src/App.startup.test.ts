import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread as Request, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { button } from './projects/components/project-dialog-play.test-utils.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const request: Request = {
  inputId: InputId.make('initial'),
  text: 'Check the release notes',
  project: '/release',
  checkout: { _tag: 'NewWorktree', base: 'main', name: 'release-notes' },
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
const remove = button('Delete thread')

test('hides acknowledged retry controls until a new attempt fails even with the same reason', () => {
  const detail = threadDetail(thread)
  const failure = 'BranchNameConflict'

  HtmlScene.start(AppNoDeps, { selected: thread.id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [thread], preview: false })
    .loaded('thread', { ...detail, startup: { request, failure, revision: 0 } })
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .expect(remove)
    .toExist()
    .click(retry)
    .resolve(CreateThread, thread.id)
    .expect(retry)
    .toBeAbsent()
    .expect(remove)
    .toBeAbsent()
    .loaded('thread', { ...detail, startup: { request, failure, revision: 1 } })
    .expect(remove)
    .toExist()
    .click(retry)
    .expectExact(CreateThread)
    .fail(CreateThread, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(retry)
    .toExist()
    .expect(remove)
    .toExist()
})

const failedRemoteStart = (failure: 'RemoteUnavailable' | 'Unavailable') =>
  HtmlScene.start(AppNoDeps, { selected: thread.id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [thread], preview: false })
    .loaded('thread', {
      ...threadDetail(thread),
      startup: {
        request: {
          ...request,
          checkout: { _tag: 'NewWorktree', base: 'main', fromRemote: true },
        },
        failure,
        revision: 0,
      },
    })
    .expect(HtmlLocator.role('group', { name: 'Checkout recovery' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('alert'))

test('blames the remote only for a failed fetch and offers no checkout recovery for it', () => {
  failedRemoteStart('RemoteUnavailable').toHaveText(
    'Could not fetch the branch. Check the remote and your access.',
  )

  failedRemoteStart('Unavailable').toHaveText(
    'Could not start the chat. Try again to send the same message.',
  )
})

test('recovers the submitted prompt from startup and retries only that request without navigating', () => {
  const other = { ...thread, id: ThreadId.make('other'), title: 'Other chat' }
  const detail = threadDetail(thread)

  const scene = HtmlScene.start(AppNoDeps, { selected: thread.id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [thread, other], preview: false })
    .loaded('thread', {
      ...detail,
      startup: { request, failure: 'UncommittedChanges', revision: 0 },
    })
    .expect(pending)
    .toHaveText('Check the release notes')
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(HtmlLocator.role('textbox', { name: 'Message draft' }))
    .toHaveAttribute('aria-disabled', 'true')
    .expect(button('Thread options'))
    .toBeAbsent()
    .expect(button('Archive Release notes'))
    .toBeAbsent()
    .expect(button('Release notes options'))
    .toBeAbsent()
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .click(retry)
    .expectExact(CreateThread)
    .expect(retry)
    .toBeAbsent()

  expect(scene.pending.at(-1)?.command.args).toEqual(request)

  scene
    .keepPending(CreateThread)
    .loaded('thread', { ...detail, status: 'Running', startup: { request, revision: 1 } })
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
      startup: {
        request: { ...request, inputId: InputId.make('second'), text: 'Another prompt' },
        revision: 0,
      },
    })
    .resolve(CreateThread, thread.id)
    .expectNone()
    .expect(pending)
    .toHaveText('Another prompt')
})
