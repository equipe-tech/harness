import { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import type { Component } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { RoomLog } from './RoomLog.ts'

const paging = document.body.hasAttribute('data-paging')
const consecutive = document.body.hasAttribute('data-consecutive')
const deliveries = document.body.hasAttribute('data-deliveries')
const count = Number(document.body.dataset['count'])
const author = ThreadId.make('payments')

const thread = {
  id: author,
  title: 'Billing',
  project: '/checkout',
  projectName: 'Checkout',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
} satisfies ThreadSummary

const draft = { text: 'Wait for the deployment. '.repeat(25), mentions: [] }

const outgoing = {
  message: draft,
  request: { project: '/checkout', group: 'payments', ...draft, post: RoomPostId.make('post-51') },
  status: 'Sending',
  since: 50,
  unconfirmed: false,
  reason: null,
} satisfies Component.Props<typeof RoomLog>['outgoing']

const statuses: ReadonlyArray<RoomPost['deliveries']> = [
  [],
  [],
  [{ thread: author, state: 'Sent' }],
  [{ thread: author, state: 'Failed', reason: 'Unavailable' }],
  [{ thread: author, state: 'Failed', reason: 'Settings' }],
  [{ thread: author, state: 'Sent' }],
]

const noon = new Date(2026, 11, 30, 12).getTime()

const post = (sequence: number): RoomPost => ({
  sequence,
  id: RoomPostId.make(`post-${sequence}`),
  at: noon + (sequence - 96) * (consecutive ? 60_000 : 300_000),
  ...(deliveries
    ? {
        text: `Post ${sequence}. Check the deployment.`,
        author: { _tag: 'User' },
        mentions: sequence > 2 ? [author] : [],
        deliveries: statuses[sequence - 1] ?? [],
      }
    : {
        text: `Post ${sequence}. ${sequence === 99 ? 'x'.repeat(1500) : 'Payment confirmed. '.repeat(sequence % 4)}`,
        author: { _tag: 'Thread', thread: author },
        mentions: [],
      }),
})

const FixtureMessage = UiSchema.TaggedEnum({
  Submitted: {},
  Confirmed: {},
  ReceivedPosts: { count: Schema.Natural },
  RequestedPage: { before: Schema.Natural },
  ReceivedPage: {},
})

const Fixture = Html.component({
  name: 'RoomLogFixture',
  model: Schema.Struct({
    start: Schema.Natural,
    total: Schema.Natural,
    before: Schema.Natural,
    pending: Schema.Boolean,
    confirmed: Schema.Boolean,
  }),
  message: FixtureMessage,
}).make({
  init: () => ({
    start: paging ? 96 : 1,
    total: count,
    before: 0,
    pending: false,
    confirmed: false,
  }),
  update: {
    Submitted: ($) => $.evolve({ pending: true }),
    Confirmed: ($) => $.evolve({ pending: false, confirmed: true, total: 51 }),
    RequestedPage: ($, { before }) => $.evolve({ before }),
    ReceivedPosts: ($, { count }) => $.evolve({ total: (total) => total + count }),
    ReceivedPage: ($) => $.evolve({ start: 46, before: 0 }),
  },
  view: (h, { start, total, before, pending, confirmed }) =>
    h.main.children(
      RoomLog(h, {
        key: 'checkout',
        props: {
          key: 'checkout',
          posts: Array.from({ length: total - start + 1 }, (_, i): RoomPost => {
            const saved = post(start + i)

            return confirmed && saved.sequence === 51
              ? { ...saved, ...draft, author: { _tag: 'User' } }
              : saved
          }),
          total,
          threads: [thread],
          members: [thread],
          hasOlder: start !== 1,
          olderStatus: before ? 'Loading' : 'Idle',
          outgoing: pending ? outgoing : null,
          resending: null,
          resends: [],
          readOnly: false,
          offline: false,
        },
        onEmit: {
          RequestedOlder: ({ before }) => FixtureMessage.RequestedPage({ before }),
          PickedThread: () => undefined,
          RequestedResend: () => undefined,
          RequestedRetry: () => undefined,
          RequestedEdit: () => undefined,
          RequestedDiscard: () => undefined,
        },
      }),
      h.div.children(
        h.button.id('pending').on('click', FixtureMessage.Submitted()).children('Send'),
        h.button.id('confirm').on('click', FixtureMessage.Confirmed()).children('Confirm'),
        h.button
          .id('append')
          .on('click', FixtureMessage.ReceivedPosts({ count: paging ? 3 : 1 }))
          .children('Append'),
        before === 96 &&
          h.button.id('prepend').on('click', FixtureMessage.ReceivedPage()).children('Prepend'),
      ),
    ),
})

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
