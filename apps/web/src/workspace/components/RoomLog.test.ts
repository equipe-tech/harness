import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { RoomDelivery, RoomPost } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { RoomLog } from './RoomLog.ts'
import { RoomLogWindow } from './RoomLogWindow.ts'

const member = (title: string): ThreadSummary => ({
  id: ThreadId.make(title),
  project: '/work',
  projectName: 'Shop',
  title,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

const api = member('API')
const search = member('Search')
const billing = member('Billing')
const members = [api, search, billing]

const post: RoomPost = {
  id: RoomPostId.make('first'),
  at: 0,
  sequence: 1,
  author: { _tag: 'User' },
  text: 'Run the checks.',
  mentions: [],
}

const props: Component.Props<typeof RoomLog> = {
  key: 'room',
  threads: members,
  members,
  posts: [],
  total: 1,
  hasOlder: false,
  olderStatus: 'Idle',
  outgoing: null,
  resending: null,
  resends: [],
  readOnly: false,
  offline: false,
}

test('keeps untrusted posts literal with only external links and no links to deleted threads', () => {
  const text = '![x](https://e.test/a.png) <img> https://github.com/shop/api/issues/5 @API #24'
  const deleted = ThreadId.make('gone')
  const author = ThreadId.make('archived-and-deleted')

  HtmlScene.start(RoomLog, {
    ...props,
    posts: [{ ...post, text, author: { _tag: 'Thread', thread: author }, mentions: [deleted] }],
  })
    .expect(HtmlLocator.role('listitem', { name: /Deleted thread.*to Deleted thread/u }))
    .toExist()
    .expect(Locator.className('room-text'))
    .toHaveText(text)
    .expect(Locator.tag('img'))
    .toBeAbsent()
    .expect(Locator.className('mention-chip'))
    .toBeAbsent()
    .expect(HtmlLocator.role('link'))
    .toHaveCount(2)
    .expect(HtmlLocator.role('link', { name: 'https://e.test/a.png' }))
    .toHaveAttribute('rel', 'noreferrer')
    .expect(HtmlLocator.role('link', { name: 'https://github.com/shop/api/issues/5' }))
    .toHaveAttribute('target', '_blank')
    .expectNone()
})

const sent = (deliveries: ReadonlyArray<RoomDelivery>) =>
  HtmlScene.start(RoomLog, {
    ...props,
    posts: [{ ...post, mentions: [api.id, search.id, billing.id], deliveries }],
  })

const again = HtmlLocator.role('button', { name: 'Send again' })

const atEnd = { visible: [post.id], atEnd: true, first: 0 }

test('reports each delivery independently and offers one resend only after all recipients settle', () => {
  const others: ReadonlyArray<RoomDelivery> = [
    { thread: search.id, state: 'Sent' },
    { thread: billing.id, state: 'Question' },
  ]

  sent([{ thread: api.id, state: 'Sending' }, ...others])
    .expect(Locator.text('Waiting to reach API…'))
    .toExist()
    .expect(Locator.text('Sent to Search.'))
    .toExist()
    .expect(Locator.text(/Sent to .*API/u))
    .toBeAbsent()
    .expect(Locator.text(/Billing has an open question/u))
    .toExist()
    .expect(again)
    .toBeAbsent()

  sent([{ thread: api.id, state: 'Failed', reason: 'Stopped' }, ...others])
    .expect(Locator.text(/You stopped API/u))
    .toExist()
    .expect(again)
    .toHaveCount(1)
    .mounted(RoomLogWindow, atEnd)
    .click(again)
    .emitted({ _tag: 'RequestedResend', post: post.id })

  sent([{ thread: api.id, state: 'Failed', reason: 'Withdrawn' }])
    .expect(Locator.text(/message to API was taken back/u))
    .toExist()
    .expect(again)
    .toBeAbsent()
})

test('keeps a marked mention whole across the fold and limits an unconfirmed retry to the same post', () => {
  const text = `${'x'.repeat(318)} @Billing ${'y'.repeat(250)}`

  const mentions = [
    { start: 319, end: 327, target: { _tag: 'Thread', thread: billing.id } },
  ] satisfies NonNullable<RoomPost['marks']>

  HtmlScene.start(RoomLog, {
    ...props,
    total: 0,
    outgoing: {
      message: { text, mentions },
      request: { project: '/work', group: 'team', post: post.id, text, mentions },
      status: 'Failed',
      since: 0,
      unconfirmed: true,
      reason: null,
    },
  })
    .expect(Locator.className('mention-chip'))
    .toHaveText('Billing')
    .expect(HtmlLocator.role('button', { name: 'Show more' }))
    .toExist()
    .expect(HtmlLocator.role('button', { name: 'Retry' }))
    .toExist()
    .expect(HtmlLocator.role('button', { name: /^(Edit|Discard)$/u }))
    .toBeAbsent()
    .mounted(RoomLogWindow, atEnd)
    .click(HtmlLocator.role('button', { name: 'Retry' }))
    .emitted({ _tag: 'RequestedRetry', post: post.id })
})
