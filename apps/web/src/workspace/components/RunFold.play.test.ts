import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { WorkDisplay } from '../../settings/preferences.ts'
import { TimelinePositions } from '../services/TimelinePositions.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { conversation } from './Conversation.ts'

const platform = Layer.mergeAll(
  TimelinePositions.layer,
  TestHost.layer(),
  WorkspaceClient.layer.pipe(Layer.provideMerge(FetchHttpClient.layer)),
)

const Timeline = Html.component({
  name: 'RunFoldPlay',
  props: Schema.Struct({ display: WorkDisplay, updates: Schema.Array(ThreadDetail) }),
  model: Schema.Struct({ received: Schema.Natural }),
  message: Schema.Literals(['Received']),
}).make({
  init: () => ({ received: 0 }),
  update: ($) => $.evolve({ received: (received) => received + 1 }),
  view: (h, { received }) => {
    const thread = h.props.updates[received]

    return h.main.children(
      h.button.on('click', 'Received').children('Receive update'),
      thread !== undefined && conversation(h, thread, false, [], h.props.display),
    )
  },
})

const user = (sequence: number, text: string) =>
  ({ _tag: 'Message', sequence, role: 'User', text, sentAt: null }) as const

const said = (sequence: number, text: string) =>
  ({ _tag: 'Message', sequence, role: 'Assistant', text, sentAt: null }) as const

const work = {
  _tag: 'Work',
  sequence: 3,
  open: false,
  startedAt: null,
  finishedAt: null,
  steps: [
    { _tag: 'WorkerQuestion', sequence: 3, text: 'Which currency?' },
    { _tag: 'WorkerQuestion', sequence: 4, text: 'Which year?' },
  ],
} as const

const running = [user(1, 'Estimate.'), said(2, 'Looking.'), work, said(5, 'Ten dollars.')]
const finished = [...running.slice(0, 3), { ...said(5, 'Ten dollars.'), final: true as const }]

const thread = (
  status: ThreadDetail['status'],
  timeline: ReadonlyArray<TimelineEntry>,
  streaming?: string,
): ThreadDetail => ({
  id: ThreadId.make('fold'),
  project: '/workspace',
  projectName: 'Workspace',
  title: 'Estimate',
  provider: 'Codex',
  status,
  lastActivityAt: null,
  sequence: 10,
  runStartedAt: null,
  model: 'codex',
  thinking: 'medium',
  speed: 'standard',
  timeline,
  ...(streaming !== undefined && { streaming }),
})

const fold = HtmlLocator.role('button', { name: /^Worked/u })
const liveFold = HtmlLocator.role('button', { name: 'Working' })
const receive = HtmlLocator.role('button', { name: 'Receive update' })
const intermediate = Locator.text('Looking.')
const answer = Locator.text('Ten dollars.')
const latestFold = Locator.inside(Locator.className('turn-latest'), fold)
const tokens = Locator.className('run-usage')
const runUsage = { inputTokens: 400, outputTokens: 70, cacheReadTokens: 300, cacheWriteTokens: 20 }

test('folds a run when it ends, reopens it in place and keeps the choice in history', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, {
      display: 'Summary',
      updates: [
        { ...thread('Running', running), runUsage },
        thread('Done', finished),
        thread('Running', [...finished, user(6, 'And in euros?')]),
      ],
    })

    yield* play.expect(liveFold).toHaveAttribute('aria-expanded', 'false')

    yield* play.expect(intermediate).toBeAbsent()

    yield* play.expect(answer).toExist()

    yield* play.expect(tokens).toExist()

    yield* play.expect(fold).toBeAbsent()

    yield* play.click(receive)

    yield* play.expect(fold).toHaveAttribute('aria-expanded', 'false')

    yield* play.expect(intermediate).toBeAbsent()

    yield* play.expect(answer).toExist()

    yield* play.click(fold)

    yield* play.expect(fold).toHaveAttribute('aria-expanded', 'true')

    yield* play
      .expect(Locator.className('turn-latest'))
      .toHaveText(/Estimate\..*Looking\..*Ten dollars\./su)

    yield* play.expect(latestFold).toExist()

    yield* play.click(receive)

    yield* play.expect(latestFold).toBeAbsent()

    yield* play.expect(fold).toHaveAttribute('aria-expanded', 'true')

    yield* play.expect(intermediate).toExist()
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('shows live activity without the draft in Zen and drops it when the run ends', async () => {
  const activity = Locator.className('working-line')

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, {
      display: 'Zen',
      updates: [
        { ...thread('Running', running.slice(0, 3), 'Partial estimate'), runUsage },
        thread('Done', finished),
      ],
    })

    yield* play.expect(activity).toExist()

    yield* play.expect(tokens).toBeAbsent()

    yield* play.expect(Locator.text('Partial estimate')).toBeAbsent()

    yield* play.expect(intermediate).toBeAbsent()

    yield* play.click(receive)

    yield* play.expect(activity).toBeAbsent()

    yield* play.expect(fold).toBeAbsent()

    yield* play.expect(answer).toExist()
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})
