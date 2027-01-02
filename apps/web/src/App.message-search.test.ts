import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { MessageMatch } from '@harness/contracts/message-search'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Query } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { blankEditor, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SearchMessages } from './queries/SearchMessages.ts'
import { workspaceHttp } from './workspace-rpc.test-utils.ts'
import { FocusPalette } from './workspace/components/CommandPalette.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import { GetThreadLocation } from './workspace/thread-organization.ts'

const row = (id: string, title: string): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/work/harness',
  projectName: 'harness',
  title,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: 50,
})

const open = row('open', 'Fix the composer')
const birds = row('birds', 'Birds of prey')
const osprey = row('osprey', 'Osprey nest')
const workspace = { threads: [open, birds, osprey], preview: false }

const match = (thread: ThreadSummary, extra: Partial<MessageMatch> = {}): MessageMatch => ({
  thread: thread.id,
  sequence: 7,
  source: 'User',
  snippet: '…where the Osprey hunts',
  sentAt: null,
  quality: 1,
  hits: 1,
  ...extra,
})

const field = HtmlLocator.role('combobox', { name: 'Search threads, projects and commands' })

const opened = () =>
  threadScene(workspace)(threadDetail(open))
    .expectMount(blankEditor)
    .fireDocument('keydown', { key: 'k', meta: true })
    .mounted(FocusPalette)
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'main' })
    .keepPending('savedProjects')

const rows = (view: ReturnType<typeof opened>) =>
  view.all(HtmlLocator.role('option')).map((option) => Locator.textOf(option))

test('lists message matches after the titles, with the author and the marked words', () => {
  const view = opened()
    .type(field, 'osprey')
    .loaded('messages', {
      query: 'osprey',
      matches: [match(osprey), match(birds), match(open, { source: 'Assistant' })],
    })

  expect(rows(view).map((text) => /You: |Agent: |Osprey nest/u.exec(text)?.[0])).toEqual([
    'Osprey nest',
    'You: ',
    'Agent: ',
  ])

  expect(view.all(Locator.tag('mark')).map((mark) => Locator.textOf(mark))).toEqual([
    'Osprey',
    'Osprey',
    'Osprey',
  ])
})

test('drops the matches of an unrelated earlier text and keeps those of a shorter one', () => {
  const view = opened()
    .type(field, 'hunt')
    .loaded('messages', { query: 'hunt', matches: [match(birds)] })
    .type(field, 'hunts')
    .keepPending('messages')

  expect(rows(view)).toHaveLength(1)

  expect(rows(view.type(field, 'falcon').keepPending('messages'))).toEqual([])
})

test('says that the search failed instead of reporting no matches', () => {
  opened()
    .type(field, 'falcon')
    .loadFailed('messages', new WorkspaceError({ reason: 'Unavailable' }))
    .expect(Locator.text('Could not search messages.'))
    .toExist()
})

test('picking a match opens its thread at the message once, and navigation forgets it', () => {
  const picked = Story.start(AppNoDeps, { selected: open.id })
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(open))
    .send(AppMessage.ToggledPalette())
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'main' })
    .keepPending('savedProjects')
    .send(AppMessage.EditedPaletteQuery({ query: 'hunts' }))
    .loaded('messages', { query: 'hunts', matches: [match(birds)] })
    .send(AppMessage.EnteredPalette({ shown: { query: 'hunts', key: 'message:birds' } }))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .expectExact(RememberThread.make({ id: birds.id }))
    .keepPending(RememberThread)
    .loaded('thread', threadDetail(birds))

  expect([picked.model.selected, picked.model.openedMessage]).toEqual([
    birds.id,
    { thread: birds.id, sequence: 7, query: 'hunts' },
  ])

  expect(picked.send(AppMessage.ShowedMessage()).model.openedMessage).toBeNull()

  const left = picked.send(AppMessage.PickedThread({ id: open.id }))

  expect(left.model.openedMessage).toBeNull()
})

const olderServer = RpcGroup.make(
  Rpc.make('CancelQueuedInput', { success: InputId, error: WorkspaceError }),
)

test('an older server finds no messages instead of failing', async () => {
  const found = await SearchMessages.get({ query: 'osprey' }).pipe(
    Effect.provide(
      Layer.merge(Query.layer(), SearchMessages.layer).pipe(
        Layer.provide(WorkspaceClient.layer),
        Layer.provide(workspaceHttp(olderServer)),
        Layer.provide(olderServer.toLayer({ CancelQueuedInput: () => Effect.die('unused') })),
      ),
    ),
    Effect.runPromise,
  )

  expect(found).toEqual({ query: 'osprey', matches: [] })
})
