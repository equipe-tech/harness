import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomId } from '@harness/contracts/room'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail } from '../../app-scene.test-utils.ts'
import { TimelinePositions } from '../services/TimelinePositions.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { conversation } from './Conversation.ts'

const thread = threadDetail({
  id: ThreadId.make('checks'),
  title: 'Checks',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  project: '/work',
  projectName: 'Checkout',
})

const read: TimelineEntry = {
  _tag: 'RoomPosts',
  sequence: 3,
  room: RoomId.make('team'),
  posts: [
    { sequence: 11, author: ThreadId.make('api'), postedAt: 10, text: '<img> **fixed**' },
    { sequence: 12, author: null, postedAt: 20, text: 'Hold off.' },
  ],
  older: 4,
}

const Timeline = Html.component({
  name: 'RoomPostsTimeline',
  model: Schema.Struct({ picked: Schema.Boolean }),
  message: Schema.Literal('Picked'),
}).make({
  init: () => ({ picked: false }),
  update: ($) => $.evolve({ picked: true }),
  view: (h, { picked }) =>
    h.main.children(
      picked && h.p.children('Opened API'),
      conversation(h, { ...thread, timeline: [read] }, false, [], 'Full', {
        links: {
          from: thread.id,
          pick: () => 'Picked',
          threads: { api: { title: 'API', archived: false, status: 'Idle', reachable: true } },
        },
      }),
    ),
})

test('a room read starts folded and expands into attributed, inert posts and the skipped count', async () => {
  const heading = HtmlLocator.role('button', { name: 'Read 2 posts in the room' })
  const author = HtmlLocator.role('link', { name: 'API' })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Timeline, {})

    yield* play.expect(heading).toHaveAttribute('aria-expanded', 'false')

    yield* play.expect(author).toBeAbsent()

    yield* play.click(heading)

    yield* play.expect(heading).toHaveAttribute('aria-expanded', 'true')

    yield* play.expect(Locator.text('<img> **fixed**')).toExist()

    yield* play.expect(Locator.text('You')).toExist()

    yield* play.expect(Locator.text('4 older posts are not shown here.')).toExist()

    yield* play.expect(author).toHaveAttribute('href', '?thread=api')

    yield* play.click(author)

    yield* play.expect(Locator.text('Opened API')).toExist()

    yield* play.expect(heading).toHaveAttribute('aria-expanded', 'true')
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TimelinePositions.layer,
        TestHost.layer(),
        WorkspaceClient.layer.pipe(Layer.provideMerge(FetchHttpClient.layer)),
      ),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
