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
const addressed = document.body.hasAttribute('data-addressed')
const tall = document.body.hasAttribute('data-tall')
const count = Number(document.body.dataset['count'])
const batch = Number(document.body.dataset['batch'] ?? (paging ? 3 : 1))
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

const recipients = Array.from({ length: 5 }, (_, i) => ({
  ...thread,
  id: ThreadId.make(`member-${i}`),
  title: `Member ${i + 1}`,
}))

const former = { ...thread, title: 'Payments'.repeat(15) }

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

const payment = (sequence: number) => {
  if (tall) {
    return 'Payment confirmed.\n'.repeat(5) + 'Invoice approved.'
  }

  return sequence === 99 ? 'x'.repeat(1500) : 'Payment confirmed. '.repeat(sequence % 4)
}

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
        text: `Post ${sequence}. ${payment(sequence)}`,
        author: { _tag: 'Thread', thread: author },
        mentions: [],
      }),
})

const addressedPost = (sequence: number): RoomPost => ({
  ...post(sequence),
  author: sequence === 1 ? { _tag: 'User' } : { _tag: 'Thread', thread: author },
  mentions: recipients.slice(0, sequence === 1 ? 5 : 3).map(({ id }) => id),
})

const FixtureMessage = UiSchema.TaggedEnum({
  Submitted: {},
  Confirmed: {},
  ReceivedPosts: { count: Schema.Natural },
  RequestedPage: { before: Schema.Natural },
  ReceivedPage: {},
  DroppedPage: {},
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
    DroppedPage: ($) => $.evolve({ start: 51 }),
  },
  view: (h, { start, total, before, pending, confirmed }) =>
    h.main.children(
      RoomLog(h, {
        key: 'checkout',
        props: {
          key: 'checkout',
          posts: Array.from({ length: total - start + 1 }, (_, i): RoomPost => {
            const saved = addressed ? addressedPost(start + i) : post(start + i)

            return confirmed && saved.sequence === 51
              ? { ...saved, ...draft, author: { _tag: 'User' } }
              : saved
          }),
          total,
          threads: addressed ? [former, ...recipients] : [thread],
          members: addressed ? recipients : [thread],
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
          .on('click', FixtureMessage.ReceivedPosts({ count: batch }))
          .children('Append'),
        start === 1 &&
          count === 100 &&
          h.button.id('drop').on('click', FixtureMessage.DroppedPage()).children('Drop'),
        before === 96 &&
          h.button.id('prepend').on('click', FixtureMessage.ReceivedPage()).children('Prepend'),
      ),
    ),
})

const tick = () => new Promise(requestAnimationFrame)

const move = async (log: HTMLElement, top: number) => {
  log.scrollTop = top

  await tick()
}

const reading = (log: HTMLElement) => {
  const line = log.getBoundingClientRect().top + 16

  const item = [...log.querySelectorAll('li')].find((row) => {
    const { top, bottom } = row.getBoundingClientRect()

    return top <= line && bottom > line
  })

  return item ? Number(item.ariaPosInSet) : null
}

const filled = (log: HTMLElement) => {
  const line = log.getBoundingClientRect().top
  const rows = [...log.querySelectorAll('li')]
  const first = rows[0]
  const last = rows.at(-1)

  return (
    first &&
    last &&
    first.getBoundingClientRect().top <= line &&
    last.getBoundingClientRect().bottom >= line + log.clientHeight
  )
}

const climb = async (log: HTMLElement) => {
  const coverage = []

  for (let i = 0; i < 25 && log.scrollTop > 1; i++) {
    await move(log, Math.max(1, log.scrollTop - 520))

    coverage.push(filled(log))
  }

  return coverage
}

const fling = async (log: HTMLElement) => {
  const coverage = await climb(log)

  const before = reading(log)

  await move(log, 0)

  coverage.push(filled(log))

  return { before, during: reading(log), filled: coverage.every(Boolean) }
}

const reverse = async (log: HTMLElement) => {
  const coverage = await climb(log)

  for (let i = 0; i < 25 && log.scrollTop + log.clientHeight < log.scrollHeight; i++) {
    await move(log, log.scrollTop + 520)

    coverage.push(filled(log))
  }

  return { filled: coverage.every(Boolean) }
}

const descend = async (log: HTMLElement) => {
  const end = log.scrollHeight - log.clientHeight
  const target = end - Number(document.body.dataset['distance'])

  for (let top = 520; top < target; top += 520) {
    await move(log, top)
  }

  await move(log, target)

  await tick()

  return {
    filled: filled(log),
    post: reading(log),
    unread: document.querySelector('.jump-latest-button')?.textContent,
    moreBelow: log.scrollHeight - log.clientHeight > end + log.clientHeight,
  }
}

const interrupt = async (log: HTMLElement) => {
  log.focus()

  const position = await fling(log)

  await new Promise<void>((resolve) => {
    log.addEventListener('keydown', () => resolve(), { once: true })

    document.dispatchEvent(new Event('climbed'))
  })

  return position
}

const drag = async (log: HTMLElement) => {
  const end = log.scrollTop

  await move(log, end - 10)

  const before = reading(log)

  await new Promise<void>((resolve) => {
    document.addEventListener('continue-drag', () => resolve(), { once: true })

    document.querySelector<HTMLButtonElement>('#append')?.click()
  })

  const stays = before !== null && reading(log) === before
  const covered = filled(log)
  let jumped = false

  for (let distance = 11; distance <= 15; distance++) {
    await move(log, end - distance)

    jumped ||= document.querySelector('.jump-latest-button') !== null
  }

  return { jumped, stays, covered }
}

const pagingFling = async (log: HTMLElement) => {
  await move(log, 80)

  await new Promise<void>((resolve) => {
    document.addEventListener('continue-fling', () => resolve(), { once: true })

    document.querySelector<HTMLButtonElement>('#prepend')?.click()
  })

  await move(log, 0)

  return {}
}

const reconnect = async (log: HTMLElement) => {
  await move(log, log.scrollTop - 10)

  await new Promise<void>((resolve) => {
    document.addEventListener('continue-scroll', () => resolve(), { once: true })
  })

  return {}
}

const hold = (event: Event) => event.stopImmediatePropagation()

const gesture = async (motion: (log: HTMLElement) => Promise<object>) => {
  const log = document.querySelector<HTMLElement>('.room-scroll')

  if (!log) {
    throw new Error('Missing room log')
  }

  log.addEventListener('scrollend', hold, true)

  const detail = await motion(log)

  log.removeEventListener('scrollend', hold, true)

  log.dispatchEvent(new Event('scrollend'))

  document.dispatchEvent(new CustomEvent('released', { detail }))
}

for (const [name, motion] of Object.entries({
  fling,
  reverse,
  descend,
  interrupt,
  drag,
  pagingFling,
  reconnect,
})) {
  document.addEventListener(name, () => void gesture(motion))
}

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
