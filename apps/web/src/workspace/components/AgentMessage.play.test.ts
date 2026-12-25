import { test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { TimelinePositions } from '../services/TimelinePositions.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { conversation } from './Conversation.ts'

const platform = Layer.mergeAll(
  TimelinePositions.layer,
  TestHost.layer(),
  WorkspaceClient.layer.pipe(Layer.provideMerge(FetchHttpClient.layer)),
)

const sender = ThreadId.make('sender')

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
          links: (id) =>
            id === sender
              ? { title: 'Plan release', status: 'Idle', archived: false, picked: 'Picked' }
              : undefined,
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
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})
