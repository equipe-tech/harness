import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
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

const thread: ThreadDetail = {
  id: ThreadId.make('sender'),
  project: '/workspace',
  projectName: 'Workspace',
  title: 'Writing',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 1,
  runStartedAt: null,
  model: 'codex',
  thinking: 'medium',
  speed: 'standard',
  timeline: [
    {
      _tag: 'Message',
      role: 'User',
      sequence: 1,
      sentAt: null,
      text: 'Read @Old plan and @Gone with @Shipping or @Shut',
      mentions: [
        { start: 5, end: 14, target: { _tag: 'Thread', thread: ThreadId.make('plan') } },
        { start: 19, end: 24, target: { _tag: 'Thread', thread: ThreadId.make('gone') } },
        { start: 30, end: 39, target: { _tag: 'Group', group: 'ship' } },
        { start: 43, end: 48, target: { _tag: 'Thread', thread: ThreadId.make('shut') } },
      ],
    },
  ],
}

const bolt = 'M13 3 5 13.5h6L11 21l8-10.5h-6L13 3Z'

const pick = ({ id }: { readonly id: ThreadId }) => ({ _tag: 'Picked' as const, id })

const Sent = Html.component({
  name: 'SentMentionsPlay',
  model: Schema.Struct({ running: Schema.Boolean, picked: Schema.String }),
  message: Schema.TaggedUnion({ Started: {}, Picked: { id: Schema.String } }),
}).make({
  init: () => ({ running: false, picked: '' }),
  update: ($, message) =>
    $.evolve(message._tag === 'Started' ? { running: true } : { picked: message.id }),
  view: (h, { running, picked }) =>
    h.main.children(
      h.button.on('click', { _tag: 'Started' as const }).children('Start thread'),
      h.output.children(picked),
      conversation(h, thread, false, [], 'Full', {
        links: {
          from: thread.id,
          threads: {
            plan: {
              title: 'Release plan',
              status: running ? 'Running' : 'Idle',
              archived: false,
              reachable: true,
            },
            shut: { title: 'Shut down', status: 'Idle', archived: true, reachable: false },
          },
          groups: { ship: { glyph: 'bolt', color: 'blue' } },
          pick,
        },
      }),
    ),
})

test('opens a reachable mentioned thread, follows its status, and keeps the label of an unknown one', async () => {
  const chip = HtmlLocator.role('link', { name: 'Old plan' })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Sent, {})

    yield* play.expect(chip).toHaveAttribute('title', 'Release plan · Idle')

    yield* play.expect(HtmlLocator.role('link')).toHaveCount(1)

    yield* play.expect(Locator.text('Gone', { exact: true })).toExist()

    yield* play.expect(Locator.text('Shipping', { exact: true })).toExist()

    yield* play.expect(Locator.text('Shut', { exact: true })).toExist()

    yield* play
      .expect(Locator.inside(Locator.attr('title', 'Shut down'), Locator.tag('a')))
      .toBeAbsent()

    yield* play.expect(Locator.attr('d', bolt)).toExist()

    yield* play.expect(Locator.attr('data-group-color', 'blue')).toExist()

    yield* play.click(HtmlLocator.role('button', { name: 'Start thread' }))

    yield* play.expect(chip).toHaveAttribute('title', 'Release plan · Running')

    yield* play.click(chip)

    yield* play.expect(Locator.tag('output')).toHaveText('plan')
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})
