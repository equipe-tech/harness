import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { DecisionUpdate, ProjectDecisions } from '@harness/contracts/project-decisions'
import type { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { DecisionNotice } from './DecisionNotice.ts'
import { ThreadDecisions, ThreadDecisionsMessage } from './ThreadDecisions.ts'

const scope = { project: '/project', thread: ThreadId.make('origin') }
const source = { thread: scope.thread, sequence: 7, revision: 2 }

const retired = {
  number: 3,
  choice: 'The former project convention.',
  instead: null,
  why: null,
  retired: true,
  replaces: null,
  source,
  at: 4000,
}

const view: ProjectDecisions = {
  ...scope,
  version: 'after-replacement',
  permitted: true,
  observer: { enabled: true, model: 'observer', thinking: 'low' },
  proposal: null,
  decisions: [
    retired,
    { ...retired, number: 4, replaces: 3, retired: false },
    { ...retired, number: 5 },
  ],
  notices: [
    { number: 3, replacement: 4 },
    { number: 5, replacement: null },
  ],
}

const session = {
  view,
  live: true,
  refreshing: false,
  room: null,
  pending: null,
  failure: null,
  replaced: null,
  acknowledged: [],
  serial: 0,
  refresh: 0,
} satisfies Component.Shared.Value<typeof ThreadDecisions>

const acknowledge: DecisionUpdate = {
  ...scope,
  version: 'after-replacement',
  change: { _tag: 'Acknowledge', number: 3 },
}

const status = HtmlLocator.role('status')
const dismiss = HtmlLocator.role('button', { name: 'Dismiss notice for D3' })

test('displays one local retired decision at a time and requests acknowledgment of its number', () => {
  const next = { ...view, notices: [{ number: 5, replacement: null }] }

  HtmlScene.start(DecisionNotice, scope)
    .shared(ThreadDecisions, session)
    .expect(status)
    .toHaveText('Project decision D3 was replaced by D4.')
    .click(dismiss)
    .sent(ThreadDecisions, ThreadDecisionsMessage.RequestedChange({ request: acknowledge }))
    .shared(ThreadDecisions, { ...session, view: next })
    .expect(status)
    .toHaveText('Project decision D5 was retired.')
})

test('suppresses dismissal and notice text while disconnected or refreshing', () => {
  HtmlScene.start(DecisionNotice, scope)
    .shared(ThreadDecisions, { ...session, live: false })
    .expect(dismiss)
    .toBeAbsent()
    .shared(ThreadDecisions, { ...session, refreshing: true })
    .expect(dismiss)
    .toBeAbsent()
})

test('keeps the notice until acknowledgment succeeds and leaves dismissal available after failure', () => {
  const failed = { request: acknowledge, reason: 'Unavailable' } as const

  HtmlScene.start(DecisionNotice, scope)
    .shared(ThreadDecisions, { ...session, pending: acknowledge })
    .expect(dismiss)
    .toBeDisabled()
    .expect(status)
    .toHaveText('Project decision D3 was replaced by D4.')
    .shared(ThreadDecisions, { ...session, failure: failed })
    .expect(dismiss)
    .toBeEnabled()
})
