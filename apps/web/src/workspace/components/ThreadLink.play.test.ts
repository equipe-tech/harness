import { expect, spyOn, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Html, MarkdownParser } from 'effect/ui/html'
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

const replying: ThreadDetail = {
  id: ThreadId.make('sender'),
  project: '/workspace',
  projectName: 'Workspace',
  title: 'Plan release',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
  sequence: 1,
  runStartedAt: null,
  model: 'codex',
  thinking: 'medium',
  speed: 'standard',
  timeline: [],
  streaming: 'See [Release work](thread://recipient)',
}

const pick = () => 'Picked' as const

const Reply = Html.component({
  name: 'ThreadLinkPlay',
  model: Schema.Struct({ running: Schema.Boolean, picked: Schema.Boolean }),
  message: Schema.Literals(['Started', 'Picked']),
}).make({
  init: () => ({ running: false, picked: false }),
  update: ($, message) => $.evolve(message === 'Started' ? { running: true } : { picked: true }),
  view: (h, { running, picked }) =>
    h.main.children(
      h.button.on('click', 'Started').children('Start thread'),
      picked && h.p.attr('role', 'status').children('Opened'),
      conversation(h, replying, false, [], 'Full', {
        links: {
          from: replying.id,
          threads: {
            recipient: {
              title: 'Release',
              status: running ? 'Running' : 'Idle',
              archived: false,
              reachable: true,
            },
          },
          pick,
        },
      }),
    ),
})

test('updates a thread chip in a streaming reply without parsing its text again', async () => {
  const chip = HtmlLocator.role('link', { name: 'Release work' })
  const parse = spyOn(MarkdownParser, 'parseMarkdownLenient')

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Reply, {})

    yield* play.expect(chip).toHaveAttribute('title', 'Release · Idle')

    expect(parse).toHaveBeenCalledTimes(1)

    yield* play.click(HtmlLocator.role('button', { name: 'Start thread' }))

    yield* play.expect(chip).toHaveAttribute('title', 'Release · Running')

    yield* play.click(chip)

    yield* play.expect(Locator.text('Opened')).toExist()

    expect(parse).toHaveBeenCalledTimes(1)
  }).pipe(
    Effect.ensuring(Effect.sync(() => parse.mockRestore())),
    Effect.scoped,
    Effect.provide(platform),
    Effect.runPromise,
  )
})
