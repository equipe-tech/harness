import { expect, test } from 'bun:test'

import { InputId, NoticeId, ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { TimelinePositions } from '../services/TimelinePositions.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { conversation } from './Conversation.ts'

const platform = (http: Layer.Layer<HttpClient.HttpClient>) =>
  Layer.mergeAll(
    TimelinePositions.layer,
    TestHost.layer(),
    WorkspaceClient.layer.pipe(Layer.provideMerge(http)),
  )

const sender = ThreadId.make('sender')
const waiting = ThreadId.make('waiting')

const Timeline = Html.component({
  name: 'AgentMessagePlay',
  props: Schema.Struct({ updates: Schema.Array(ThreadDetail) }),
  model: Schema.Struct({ received: Schema.Natural }),
  message: Schema.Literals(['Received', 'Picked']),
}).make({
  init: () => ({ received: 0 }),
  update: ($, message) =>
    message === 'Received' ? $.evolve({ received: (received) => received + 1 }) : $.model,
  view: (h, { received }) => {
    const thread = h.props.updates[received]

    return h.main.children(
      h.button.on('click', 'Received').children('Receive update'),
      thread !== undefined &&
        conversation(h, thread, false, [], 'Full', {
          links: {
            from: thread.id,
            threads: {
              [sender]: { title: 'Plan release', status: 'Idle', archived: false, reachable: true },
              [waiting]: {
                title: 'Check',
                status: 'Running',
                boardWait: 'to start Check the guide',
                archived: false,
                reachable: true,
              },
            },
            pick: () => 'Picked',
          },
        }),
    )
  },
})

const incoming = {
  _tag: 'Message',
  role: 'Agent',
  sequence: 1,
  inputId: InputId.make('check'),
  text: 'Check the contract',
  origin: { thread: sender, request: InputId.make('check'), kind: 'Request' },
  sentAt: null,
} as const

const detail = (timeline: ThreadDetail['timeline']): ThreadDetail => ({
  id: ThreadId.make('recipient'),
  project: '/workspace',
  projectName: 'Workspace',
  title: 'Contract',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 10,
  runStartedAt: null,
  model: 'codex',
  thinking: 'medium',
  speed: 'standard',
  timeline,
})

const row = HtmlLocator.role('button', { name: 'Request from Plan release' })
const openThread = HtmlLocator.role('link', { name: 'Open thread' })

test('keeps a collapsed first request collapsed after its thread accepts it', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, {
      updates: [detail([{ ...incoming, queued: true }]), detail([{ ...incoming, sequence: 2 }])],
    })

    yield* play.expect(row).toHaveAttribute('aria-expanded', 'true')

    yield* play.expect(openThread).toExist()

    yield* play.click(row)

    yield* play.expect(row).toHaveAttribute('aria-expanded', 'false')

    yield* play.expect(openThread).toBeAbsent()

    yield* play.click(HtmlLocator.role('button', { name: 'Receive update' }))

    yield* play.expect(Locator.attr('data-entry', '2')).toExist()

    yield* play.expect(row).toHaveAttribute('aria-expanded', 'false')

    yield* play.click(row)

    yield* play.expect(row).toHaveAttribute('aria-expanded', 'true')

    yield* play.expect(openThread).toHaveAttribute('href', '?thread=sender')
  }).pipe(Effect.scoped, Effect.provide(platform(FetchHttpClient.layer)), Effect.runPromise)
})

test('a notice names its sender and keeps its fold when the thread reads it', async () => {
  const notice = {
    _tag: 'ThreadNotice',
    sequence: 2,
    notice: NoticeId.make('hold'),
    source: sender,
    text: 'Hold the heavy tests.',
    sentAt: null,
  } as const

  const user = { _tag: 'Message', role: 'User', sequence: 1, text: 'Go', sentAt: null } as const
  const heading = HtmlLocator.role('button', { name: 'Notice from Plan release' })
  const delivery = Locator.className('thread-request-state')

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, {
      updates: [
        detail([user, { ...notice, queued: true }]),
        detail([user, { ...notice, sequence: 3 }]),
      ],
    })

    yield* play.expect(heading).toHaveAttribute('aria-expanded', 'false')

    yield* play.expect(delivery).toHaveText('Queued')

    yield* play
      .expect(Locator.className('thread-request-title'))
      .toHaveText('Notice from Plan release')

    yield* play.click(heading)

    yield* play.expect(openThread).toHaveAttribute('href', '?thread=sender')

    yield* play.click(HtmlLocator.role('button', { name: 'Receive update' }))

    yield* play.expect(Locator.attr('data-entry', '3')).toExist()

    yield* play.expect(heading).toHaveAttribute('aria-expanded', 'true')

    yield* play.expect(delivery).toBeAbsent()
  }).pipe(Effect.scoped, Effect.provide(platform(FetchHttpClient.layer)), Effect.runPromise)
})

test('reads files of a result from the thread that wrote it and only after a click', async () => {
  const result = {
    ...incoming,
    text: JSON.stringify({
      status: 'completed',
      answer: 'See [the notes](./README.md) and ![the chart](./chart.png)',
    }),
    origin: { ...incoming.origin, kind: 'Outcome' },
  } as const

  const files = Locator.className('message-file-link')
  const reads: Array<string> = []

  const network = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.mapRequest((request) => {
        if (request.body._tag === 'Uint8Array') {
          reads.push(new TextDecoder().decode(request.body.body))
        }

        return request
      }),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, {
      updates: [
        detail([result]),
        detail([{ ...result, origin: { ...result.origin, thread: ThreadId.make('gone') } }]),
      ],
    })

    yield* play.expect(files).toHaveCount(2)

    yield* play.expect(Locator.className('message-file-inline-status')).toBeAbsent()

    expect(reads).toEqual([])

    yield* play.click(Locator.and(files, Locator.attr('title', './README.md')))

    expect(reads.join('')).toContain('"payload":{"id":"sender","path":"./README.md"}')

    yield* play.click(HtmlLocator.role('button', { name: 'Close preview' }))

    yield* play.click(HtmlLocator.role('button', { name: 'Receive update' }))

    yield* play.expect(files).toBeAbsent()

    yield* play.expect(Locator.text('the notes')).toExist()
  }).pipe(Effect.scoped, Effect.provide(platform(network)), Effect.runPromise)
})

test('names what the recipient waits for, apart from a question to its user', async () => {
  const sent = {
    _tag: 'ThreadRequest',
    sequence: 1,
    request: InputId.make('release'),
    target: ThreadId.make('client'),
    text: 'Release the client',
    sentAt: null,
    status: 'running',
    waitingFor: ['Deploy', 'Smoke tests'],
  } as const

  const { waitingFor: _, ...asking } = { ...sent, status: 'waiting' } as const

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, { updates: [detail([sent]), detail([asking])] })

    yield* play.expect(Locator.text('Waiting for Deploy and 1 more')).toExist()

    yield* play.click(HtmlLocator.role('button', { name: 'Request to Unavailable thread' }))

    yield* play.expect(Locator.text('Waiting for Deploy, Smoke tests')).toExist()

    yield* play.click(HtmlLocator.role('button', { name: 'Receive update' }))

    yield* play.expect(Locator.text('Waiting for Deploy and 1 more')).toBeAbsent()

    yield* play.expect(Locator.text('Waiting')).toExist()
  }).pipe(Effect.scoped, Effect.provide(platform(FetchHttpClient.layer)), Effect.runPromise)
})

test('an invited member that waits on the Board is not shown as running', async () => {
  const invited = {
    _tag: 'ThreadRequest',
    sequence: 1,
    request: InputId.make('invitation:check'),
    target: waiting,
    text: 'You are invited',
    sentAt: null,
    status: 'running',
  } as const

  const finished = { ...invited, status: 'completed' } as const
  const state = Locator.className('thread-request-state')

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, {
      updates: [detail([invited]), detail([finished])],
    })

    yield* play.expect(state).toHaveText('Waiting to start Check the guide')

    yield* play.click(HtmlLocator.role('button', { name: 'Receive update' }))

    yield* play.expect(state).toHaveText('Completed')
  }).pipe(Effect.scoped, Effect.provide(platform(FetchHttpClient.layer)), Effect.runPromise)
})

test('shows why a request failed to its sender, collapsed and expanded', async () => {
  const reason = 'The base branch is not on its remote.'
  const request = InputId.make('start')

  const sent = {
    _tag: 'ThreadRequest',
    sequence: 1,
    request,
    target: ThreadId.make('unplaced'),
    text: 'Fix the login form',
    sentAt: null,
    status: 'failed',
    reason: 'RemoteBranchMissing',
  } as const

  const outcome = {
    ...incoming,
    sequence: 2,
    inputId: InputId.make('outcome'),
    text: JSON.stringify({ status: 'failed', reason }),
    origin: { thread: sent.target, request, kind: 'Outcome' },
  } as const

  const failures = Locator.text(reason)

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, { updates: [detail([sent, outcome])] })

    const rows = ['Request to Unavailable thread', 'Result from Unavailable thread'].map((name) =>
      HtmlLocator.role('button', { name }),
    )

    yield* play.expect(failures).toHaveCount(2)

    for (const row of rows) {
      yield* play.click(row)
    }

    yield* play.expect(failures).toHaveCount(2)
  }).pipe(Effect.scoped, Effect.provide(platform(FetchHttpClient.layer)), Effect.runPromise)
})
