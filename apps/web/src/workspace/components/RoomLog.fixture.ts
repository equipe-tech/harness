import { ThreadId } from '@harness/contracts/ids'
import { RoomId, RoomPostId } from '@harness/contracts/room'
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
const jumping = document.body.hasAttribute('data-jumping')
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
  request: {
    room: RoomId.make('checkout'),
    project: '/checkout',
    group: 'payments',
    ...draft,
    post: RoomPostId.make('post-51'),
  },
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
  if (jumping) {
    return 'Paid.'
  }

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

const coverage = (log: HTMLElement, post?: number) => {
  const line = log.getBoundingClientRect().top
  const rows = [...log.querySelectorAll('li')]
  const first = rows[0]
  const last = rows.at(-1)

  if (!first || !last) {
    return { scrollTop: log.scrollTop, mounted: [] }
  }

  const top = first.getBoundingClientRect().top
  const bottom = last.getBoundingClientRect().bottom

  const mounted = post === undefined || rows.some((row) => Number(row.ariaPosInSet) === post)

  if (mounted && top <= line && bottom >= line + log.clientHeight) {
    return true
  }

  return {
    scrollTop: log.scrollTop,
    mounted: [first.ariaPosInSet, last.ariaPosInSet],
    covered: [top, bottom],
    viewport: [line, line + log.clientHeight],
  }
}

const waitForCoverage = async (log: HTMLElement, post?: number) => {
  if (coverage(log, post) === true) {
    return true
  }

  const { promise, resolve } = Promise.withResolvers<ReturnType<typeof coverage>>()
  const deadline = AbortSignal.timeout(3000)

  const check = () => {
    const result = coverage(log, post)

    if (result === true || deadline.aborted) {
      observer.disconnect()

      deadline.removeEventListener('abort', check)

      resolve(result)
    }
  }

  const observer = new MutationObserver(check)

  observer.observe(log, { childList: true, subtree: true, attributeFilter: ['style'] })

  deadline.addEventListener('abort', check, { once: true })

  return promise
}

const climb = async (log: HTMLElement, stop = 1) => {
  for (let i = 0; i < 25 && log.scrollTop > stop; i++) {
    await move(log, Math.max(stop, log.scrollTop - 520))

    const filled = await waitForCoverage(log)

    if (filled !== true) {
      return filled
    }
  }

  return true
}

const fling = async (log: HTMLElement) => {
  const climbed = await climb(log)

  if (climbed !== true) {
    return { filled: climbed }
  }

  const before = reading(log)

  await move(log, 0)

  const filled = await waitForCoverage(log)

  return { before, during: reading(log), filled }
}

const reverse = async (log: HTMLElement) => {
  let filled = await climb(log)

  for (
    let i = 0;
    i < 25 && filled === true && log.scrollTop + log.clientHeight < log.scrollHeight;
    i++
  ) {
    await move(log, log.scrollTop + 520)

    filled = await waitForCoverage(log)
  }

  return { filled }
}

const lastStep = async (log: HTMLElement) => {
  const climbed = await climb(log, 664)

  if (climbed !== true) {
    return { filled: climbed }
  }

  const ready = await waitForCoverage(log, 16)

  if (ready !== true) {
    return { filled: ready }
  }

  await tick()

  log.scrollTop = 144

  log.dispatchEvent(new Event('scroll'))

  log.addEventListener('scroll', hold, { capture: true, once: true })

  log.scrollTop = 1

  const before = reading(log)

  const filled = await waitForCoverage(log, 12)

  return { before, during: reading(log), filled }
}

const descend = async (log: HTMLElement) => {
  const end = log.scrollHeight - log.clientHeight
  const target = end - Number(document.body.dataset['distance'])

  for (let top = 520; top < target; top += 520) {
    await move(log, top)
  }

  await move(log, target)

  const filled = await waitForCoverage(log)

  return {
    filled,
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

  const covered = await waitForCoverage(log)

  const stays = before !== null && reading(log) === before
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
  lastStep,
  descend,
  interrupt,
  drag,
  pagingFling,
  reconnect,
})) {
  document.addEventListener(name, () => void gesture(motion))
}

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
