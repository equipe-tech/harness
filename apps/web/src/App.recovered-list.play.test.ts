import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { appServices } from './app-mount.test-utils.ts'
import { run } from './app-play.test-utils.ts'
import { threadDetail, threadSummary, userMessage } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { calm, directory, entry, id, preferences } from './window-attention.test-utils.ts'
import {
  interruptibleWatch,
  unavailable,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'

const requests = workspaceRequests(
  'GetNewChat',
  'GetProviderUsage',
  'GetThreadAlertPreviews',
  'GetThreadRules',
  'ListProjects',
  'MarkThreadRead',
)

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetNewChat: unavailable,
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      GetThreadAlertPreviews: unavailable,
      GetThreadRules: unavailable,
      ListProjects: unavailable,
      MarkThreadRead: unavailable,
    }),
  ),
)

const settled = (status: 'Done' | 'Idle', sequence = 7): ThreadSummary => ({
  ...calm,
  status,
  lastActivityAt: sequence,
  lifecycleSequence: sequence,
  alert: { kind: 'Done', sequence },
})

const detailOf = (row: ThreadSummary): ThreadDetail => ({
  ...threadDetail(row),
  sequence: row.alert?.sequence ?? 0,
  timeline: [userMessage(1, 'Import the customers')],
})

const inbox = HtmlLocator.role('button', { name: /^Inbox/ })
const rows = Locator.inside(Locator.className('inbox-overview'), Locator.className('inbox-row'))

const windows = {
  Local: {},
  Studio: { directory: directory('studio', entry('Studio')) },
}

const overInbox = Effect.fnUntraced(function* (place: keyof typeof windows, row: ThreadSummary) {
  const lists = yield* Queue.unbounded<Workspace | null>()
  const details = yield* Queue.unbounded<ThreadDetail | null>()

  const play = yield* HtmlPlay.make(
    App.pipe(
      Component.provide(
        appServices(
          client,
          workspaceProtocol(interruptibleWatch(lists), () => interruptibleWatch(details)),
        ),
      ),
    ),
    { selected: id, desktop: true, initialPreferences: preferences, ...windows[place] },
  )

  const list = (next: ThreadSummary | null, ...others: ReadonlyArray<ThreadSummary>) =>
    Queue.offer(lists, next && { preview: false, threads: [next, ...others] }).pipe(
      Effect.andThen(TestClock.adjust('6 seconds')),
      Effect.andThen(TestHost.settle),
    )

  const detail = (next: ThreadSummary | null) =>
    Queue.offer(details, next && detailOf(next)).pipe(
      Effect.andThen(TestClock.adjust('6 seconds')),
      Effect.andThen(TestHost.settle),
    )

  const badge = () =>
    play.root
      .log()
      .flatMap((logged) =>
        logged._tag === 'SubscriptionStarted' && logged.key.startsWith('attention-')
          ? [logged.key]
          : [],
      )
      .at(-1)

  const counts = (count: number) =>
    Effect.gen(function* () {
      yield* play.expect(inbox).toHaveText(count === 0 ? 'Inbox' : `Inbox${count}`)

      yield* play.expect(rows).toHaveCount(count)
    })

  yield* list(row)

  yield* play.click(inbox)

  yield* detail(row)

  const keepsThroughDrops = Effect.fnUntraced(function* (listed: ThreadSummary, count: number) {
    for (const lost of [[null], [null, null], [null]]) {
      yield* Effect.forEach(lost, detail)

      yield* list(null)

      yield* counts(count)

      expect(badge()).toBe(`attention-${count}`)

      yield* list(listed)

      yield* counts(count)

      expect(badge()).toBe(`attention-${count}`)
    }
  })

  return { play, list, detail, counts, badge, keepsThroughDrops }
})

const draft = AppMessage.EditedDraft({
  id,
  message: { text: 'Keep this note', mentions: [] },
  caret: null,
})

const places = ['Local', 'Studio'] as const

test.each(places)(
  'a result read elsewhere leaves the Inbox of %s before its detail returns',
  (place) =>
    run(
      Effect.gen(function* () {
        const { play, list, detail, counts, badge, keepsThroughDrops } = yield* overInbox(
          place,
          settled('Done'),
        )

        play.root.send(draft)

        yield* counts(1)

        yield* detail(null)

        yield* list(null)

        yield* counts(1)

        yield* list(settled('Idle'))

        expect(badge()).toBe('attention-0')

        yield* counts(0)

        yield* keepsThroughDrops(settled('Idle'), 0)

        yield* play.expect(Locator.text('Import the customers')).toExist()

        expect(play.root.model()).toMatchObject({
          openAlerts: [],
          drafts: { [id]: { message: { text: 'Keep this note' } } },
        })

        yield* detail(settled('Idle'))

        yield* counts(0)
      }),
    ),
)

test.each(places)(
  'a result marked unread elsewhere enters the Inbox of %s before its detail returns',
  (place) =>
    run(
      Effect.gen(function* () {
        const { list, detail, counts, badge, keepsThroughDrops } = yield* overInbox(
          place,
          settled('Idle'),
        )

        yield* counts(0)

        yield* detail(null)

        yield* list(null)

        yield* counts(0)

        yield* list(settled('Done'))

        expect(badge()).toBe('attention-1')

        yield* counts(1)

        yield* keepsThroughDrops(settled('Done'), 1)

        yield* detail(settled('Done'))

        yield* counts(1)
      }),
    ),
)

test('a live detail still moves the Inbox ahead of the list, and a plain drop keeps what it showed', () =>
  run(
    Effect.gen(function* () {
      const { list, detail, counts } = yield* overInbox('Studio', settled('Idle'))

      yield* detail(settled('Done', 9))

      yield* counts(1)

      yield* list(null)

      yield* detail(null)

      yield* counts(1)

      yield* list(settled('Done', 9))

      yield* counts(1)

      yield* detail(settled('Idle', 9))

      yield* counts(0)
    }),
  ))

test.each(places)(
  'a list that moved on after only the detail was lost keeps its say in %s',
  (place) =>
    run(
      Effect.gen(function* () {
        const { list, detail, counts, keepsThroughDrops } = yield* overInbox(place, settled('Done'))

        yield* detail(null)

        yield* counts(1)

        yield* list(settled('Idle'))

        yield* counts(0)

        yield* keepsThroughDrops(settled('Idle'), 0)
      }),
    ),
)

const lossOrders = [
  ['the list', ['list', 'detail']],
  ['the detail', ['detail', 'list']],
] as const

test.each(lossOrders)(
  'a detail read after the last list keeps its say when %s is lost first',
  (_, order) =>
    run(
      Effect.gen(function* () {
        const { list, detail, counts } = yield* overInbox('Studio', settled('Done'))
        const lose = { list, detail }

        yield* list(null)

        yield* detail(null)

        yield* list(settled('Done'))

        yield* detail(settled('Idle'))

        yield* counts(0)

        yield* Effect.forEach(order, (watch) => lose[watch](null))

        yield* counts(0)
      }),
    ),
)

test.each(lossOrders)(
  'a detail ahead of a list that moved for another thread keeps its say when %s is lost first',
  (_, order) =>
    run(
      Effect.gen(function* () {
        const { list, detail, counts } = yield* overInbox('Studio', settled('Idle'))
        const lose = { list, detail }

        yield* detail(settled('Done', 9))

        yield* list(settled('Idle'), threadSummary({ id: ThreadId.make('other'), title: 'Audit' }))

        yield* counts(1)

        yield* Effect.forEach(order, (watch) => lose[watch](null))

        yield* counts(1)
      }),
    ),
)
