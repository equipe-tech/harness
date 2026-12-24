import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('covered')
const inputId = InputId.make('held')

const row: ThreadSummary = {
  id,
  project: '/project',
  projectName: 'project',
  title: 'Review',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const workspace = { threads: [row], preview: false }
const resumed = { ...workspace, reconnectGeneration: 1 }

const start = () =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(row))

const heldOffline = () =>
  start()
    .send(AppMessage.EditedDraft({ id, message: { text: 'Ship it', mentions: [] }, caret: null }))
    .loaded('workspace', { ...resumed, reconnecting: true })
    .send(AppMessage.SubmittedDraft({ id, newInputId: inputId }))
    .resolve(SaveDraft, Component.noop)
    .send(AppMessage.OpenedInbox())

const reconnect = (story: ReturnType<typeof start>) => {
  story
    .loaded('workspace', resumed)
    .loaded('thread', { ...threadDetail(row), reconnectGeneration: 1 })
    .subscription('reconnected-covered-held', AppMessage.ReconnectedDraft({ id, inputId }))
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({
    id: 'covered',
    inputId: 'held',
    text: 'Ship it',
  })
}

test('delivers a message waiting for the connection after the Inbox opens and closes', () => {
  reconnect(heldOffline().send(AppMessage.ClosedInbox()))
})

test('delivers a message waiting for the connection while the Inbox still covers its thread', () => {
  reconnect(heldOffline())
})

test('puts a chat created under the Inbox in place without closing the overview', () => {
  const created = ThreadId.make('created')

  const story = start()
    .send(AppMessage.StartedChat({}))
    .send(AppMessage.SubmittedChat({ inputId }))
    .send(AppMessage.OpenedInbox())
    .send(AppMessage.CreatedThread({ id: created, pending: { inputId, text: 'Start here' } }))
    .resolve(RememberThread, undefined)
    .keepPending('thread')

  expect(story.model).toMatchObject({ inboxOpen: true, selected: 'created', composing: false })

  story.send(AppMessage.ClosedInbox())

  expect(story.model).toMatchObject({ inboxOpen: false, selected: 'created', composing: false })
})
