import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { PullRequestHold } from '@harness/contracts/pull-request'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import {
  blankEditor,
  edited,
  sent,
  threadDetail,
  threadScene,
  threadSummary,
  userMessage,
  workspaceOf,
} from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { match, matches } from './workspace/pull-request-match.test-utils.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('writing')
const thread = threadDetail(threadSummary({ id, title: 'Writing' }))
const workspace = workspaceOf(thread)

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const rows = HtmlLocator.role('option')
const active = Locator.and(rows, Locator.attr('aria-selected', 'true'))
const quota = match(42, { title: 'Limit the quota', state: 'Merged' })

const { author: _author, updatedAt: _updatedAt, ...mentioned } = quota
const target = { _tag: 'PullRequest' as const, ...mentioned }

const scene = (detail: ThreadDetail = thread) =>
  threadScene(workspaceOf(detail))(detail).expectMount(blankEditor)

test('sends the merged pull request that Enter picks, with what the model needs', () => {
  const view = scene()
    .mounted(ChipEditor, edited('Revert #42'))
    .loaded('recentPullRequests', matches([match(420), quota]))
    .expect(rows)
    .toHaveCount(2)
    .expect(active)
    .toHaveText('#42Limit the quotaMerged')
    .keydown(draft, 'Enter')
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view)).toMatchObject({
    text: 'Revert #42 ',
    mentions: [{ start: 7, end: 10, target }],
  })
})

test('never shows the results of an older query under a newer one', () => {
  scene()
    .mounted(ChipEditor, edited('See #quo'))
    .loaded('recentPullRequests', matches([]))
    .loaded('foundPullRequests', matches([quota]))
    .expect(rows)
    .toHaveCount(1)
    .mounted(ChipEditor, edited('See #login'))
    .expect(rows)
    .toBeAbsent()
    .loaded('foundPullRequests', matches([match(7, { title: 'Fix login' })]))
    .expect(active)
    .toHaveText('#7Fix loginOpen')
})

const holds: ReadonlyArray<PullRequestHold['reason']> = [
  'SignedOut',
  'Refused',
  'RateLimited',
  'Offline',
]

test.each(holds)('sends a plain # while GitHub is unavailable: %s', (reason) => {
  const view = scene()
    .mounted(ChipEditor, edited('Fix #12'))
    .loaded('recentPullRequests', matches([], { hold: { reason, until: null } }))
    .loaded('foundPullRequests', matches([], { hold: { reason, until: null } }))
    .expect(HtmlLocator.role('status'))
    .toExist()
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view).text).toBe('Fix #12')
  expect(sent(view).mentions ?? []).toEqual([])
})

test('sends a plain # at once while GitHub is still answering', () => {
  const view = scene()
    .mounted(ChipEditor, edited('Fix #12'))
    .keepPending('recentPullRequests')
    .keepPending('foundPullRequests')
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)

  expect(sent(view).text).toBe('Fix #12')
})

const message = { text: 'Revert #42', mentions: [{ start: 7, end: 10, target }] }

test('recalls the pull request of an earlier prompt', () => {
  const earlier = { ...userMessage(1, message.text), mentions: message.mentions }

  scene({ ...thread, timeline: [earlier] })
    .keydown(draft, 'ArrowUp')
    .expectMount(
      ChipEditor({ value: message, readOnly: false, acceptsImages: false, autofocus: true }),
    )
})

test('keeps the pull request in the draft after an older server refuses it', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', thread)
    .send(AppMessage.EditedDraft({ id, message, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('sent') }))
    .send(AppMessage.RejectedDraft({ id, inputId: InputId.make('sent'), reason: 'ServerOutdated' }))

  expect(story.model.drafts[id]).toMatchObject({ message, error: 'ServerOutdated' })
})
