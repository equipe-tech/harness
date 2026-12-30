import { expect, test } from 'bun:test'

import { RoomError, RoomPostId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { asking, mountRoom, roomRetryPages, runRoom } from './App.room-questions.fixture.ts'
import { button } from './button-locator.fixture.ts'
import { post } from './room-post.fixture.ts'
import { openPage, roomId } from './room-posts.fixture.ts'

const api = asking('API', 1)
const saved: RoomPost = { ...post(1), deliveries: [{ thread: api.id, state: 'Question' }] }

const other = {
  ...saved,
  id: post(2).id,
  sequence: 2,
  deliveries: [{ thread: api.id, state: 'Failed' }],
} satisfies RoomPost

const { page, props, key, recent, reconnected, history, heldPosts, freshPage, refreshed, moved } =
  roomRetryPages(api, saved, other)

const off = { ...props, watched: { ...page, settings: { collaboration: false } } }
const first = Locator.attr('aria-posinset', '1')
const second = Locator.attr('aria-posinset', '2')
const resend = Locator.inside(first, button('Send again'))
const alert = HtmlLocator.role('alert')
const retry = button('Retry')
const edit = button('Edit')
const discard = button('Discard')
const disabled = '"Let agents work with other threads" is off, so nobody can post here.'

const sent: RoomPost = { ...saved, deliveries: [{ thread: api.id, state: 'Sent' }] }
const sending: RoomPost = { ...saved, deliveries: [{ thread: api.id, state: 'Sending' }] }
const loaded = { room: roomId, posts: [sent], total: 2, hasOlder: false }
const sentRow = Locator.inside(first, Locator.text('Sent to API.'))
const question = Locator.inside(first, Locator.text(/API has an open question/u))

test.each(heldPosts)(
  'a resend receipt replaces the question in the $source when the socket misses delivery',
  ({ initial, restored }) =>
    runRoom(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const { play } = yield* mountRoom(initial, sent, release)

        yield* play.click(resend)

        play.root.setProps({ ...initial, watched: { ...initial.watched, reconnecting: true } })

        yield* Deferred.succeed(release, undefined)

        yield* TestHost.settle

        play.root.setProps({ ...initial, watched: restored })

        yield* play.expect(sentRow).toExist()

        yield* play.expect(resend).toBeAbsent()

        play.root.send(AppMessage.ResentRoomPost({ key, post: saved.id }))

        expect(play.root.model()?.rooms.resending).toBeNull()
        expect(play.root.model()?.rooms.accepted).toEqual({})

        play.root.setProps({ ...initial, watched: { ...page, generation: 2 } })

        yield* play.expect(resend).toBeDisabled(false)

        expect(play.root.model()?.rooms.resends).toEqual([])
      }),
    ),
)

test.each(heldPosts)(
  'an uncertain resend failure before reconnect reloads the $source',
  ({ initial, restored }) =>
    runRoom(
      Effect.gen(function* () {
        const { play } = yield* mountRoom(initial, 'Unavailable', undefined, loaded)

        yield* play.click(resend)

        yield* play.expect(Locator.inside(first, alert)).toExist()

        play.root.setProps({ ...initial, watched: restored })

        yield* play.expect(first).toBeAbsent()

        play.root.send(AppMessage.RequestedOlderPosts({ key, before: 2 }))

        yield* play.expect(sentRow).toExist()

        expect(play.root.model()?.rooms.resends).toEqual([])
      }),
    ),
)

const refused = (row: RoomPost) =>
  Effect.gen(function* () {
    const failure = new RoomError({ reason: 'CollaborationOff' })
    const { play } = yield* mountRoom(history, failure, undefined, { ...loaded, posts: [row] })

    yield* play.click(resend)

    play.root.setProps({ ...history, watched: reconnected })

    yield* play.expect(first).toBeAbsent()

    play.root.send(AppMessage.RequestedOlderPosts({ key, before: 2 }))

    return play
  })

test('a definite resend refusal keeps its error on an unchanged reloaded row', () =>
  runRoom(
    Effect.gen(function* () {
      const play = yield* refused(saved)

      yield* play.expect(resend).toBeDisabled(false)

      yield* play.expect(Locator.inside(first, alert)).toHaveText(disabled)
    }),
  ))

test('a changed delivery replaces a definite refusal on a reloaded older row', () =>
  runRoom(
    Effect.gen(function* () {
      const play = yield* refused(sent)

      yield* play.expect(sentRow).toExist()

      yield* play.expect(Locator.inside(first, alert)).toBeAbsent()
    }),
  ))

const lateReplies = [
  { label: 'Sending', result: sending },
  { label: 'Busy', result: new WorkspaceError({ reason: 'Busy' }) },
]

test.each(heldPosts.flatMap((held) => lateReplies.map((reply) => ({ ...held, ...reply }))))(
  'a late $label reply does not strand the $source after a reconnect',
  ({ initial, restored, result }) =>
    runRoom(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const { play } = yield* mountRoom(initial, result, release, loaded)

        yield* play.click(resend)

        play.root.setProps({ ...initial, watched: restored })

        yield* Deferred.succeed(release, undefined)

        yield* play.expect(first).toBeAbsent()

        yield* play.expect(second).toExist()

        play.root.send(AppMessage.RequestedOlderPosts({ key, before: 2 }))

        yield* play.expect(sentRow).toExist()

        expect(play.root.model()?.rooms.resends).toEqual([])

        play.root.setProps({
          ...initial,
          watched: openPage({ room: roomId, posts: [post(71)], total: 71, hasOlder: true }),
        })

        yield* play.expect(first).toBeAbsent()

        expect(play.root.model()?.rooms.older).toBeNull()
      }),
    ),
)

const askedAgain = {
  ...history,
  watched: {
    ...recent,
    olderDeliveries: [
      { _tag: 'Delivered', post: saved.id, deliveries: [{ thread: api.id, state: 'Question' }] },
    ],
  },
} satisfies typeof props

test('a third resend reports its own failure after a refreshed question', () =>
  runRoom(
    Effect.gen(function* () {
      const replies = [sending, new WorkspaceError({ reason: 'Unavailable' })]

      const { play } = yield* mountRoom(
        props,
        () => replies.shift() ?? new RoomError({ reason: 'CollaborationOff' }),
      )

      yield* play.click(resend)

      yield* play.click(resend)

      play.root.setProps(refreshed)

      yield* play
        .expect(Locator.inside(first, alert))
        .toHaveText('Could not send it again. Try again.')

      yield* play.click(resend)

      yield* play.expect(Locator.inside(first, alert)).toHaveText(disabled)
    }),
  ))

test('a failure before the refresh subscription runs still reloads a later prefix', () =>
  runRoom(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const { play } = yield* mountRoom(props, 'Unavailable', release, loaded)

      yield* play.click(resend)

      play.root.setProps({ ...refreshed, manual: true })

      yield* play.expect(question).toExist()

      yield* play.expect(resend).toBeDisabled()

      yield* Deferred.succeed(release, undefined)

      yield* play.expect(Locator.inside(first, alert)).toExist()

      play.root.setProps(moved)

      yield* play.expect(first).toBeAbsent()

      play.root.send(AppMessage.RequestedOlderPosts({ key, before: 2 }))

      yield* play.expect(sentRow).toExist()
    }),
  ))

test('a late receipt reaches a refreshed post now in the prefix', () =>
  runRoom(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const { play } = yield* mountRoom(props, sent, release)

      yield* play.click(resend)

      play.root.setProps(refreshed)

      yield* play.expect(resend).toBeDisabled()

      play.root.setProps(moved)

      yield* Deferred.succeed(release, undefined)

      yield* play.expect(sentRow).toExist()
    }),
  ))

test('a fresh page keeps a running resend and its late failure until delivery changes', () =>
  runRoom(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const { play } = yield* mountRoom(props, 'Unavailable', release)

      yield* play.click(resend)

      play.root.setProps(refreshed)

      yield* play.expect(resend).toBeDisabled()

      yield* Deferred.succeed(release, undefined)

      yield* play
        .expect(Locator.inside(first, alert))
        .toHaveText('Could not send it again. Try again.')

      yield* play.expect(resend).toBeDisabled(false)

      play.root.setProps({ ...props, watched: { ...refreshed.watched, posts: [sent, other] } })

      yield* play.expect(Locator.inside(first, alert)).toBeAbsent()

      expect(play.root.model()?.rooms.resends).toEqual([])
    }),
  ))

test('a fresh page preserves a failed resend only while its deliveries are unchanged', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(props, 'Busy')

      yield* play.click(resend)

      play.root.setProps(refreshed)

      yield* play.expect(Locator.inside(first, alert)).toExist()

      play.root.setProps(freshPage(sent, 2))

      yield* play.expect(Locator.inside(first, alert)).toBeAbsent()

      expect(play.root.model()?.rooms.resends).toEqual([])
    }),
  ))

test('a connected Sending reply without a frame keeps the question retryable until reconnect', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(history, sending)

      yield* play.click(resend)

      yield* play.expect(question).toExist()

      yield* play.expect(resend).toBeDisabled(false)

      play.root.setProps({ ...history, watched: reconnected })

      yield* play.expect(first).toBeAbsent()
    }),
  ))

const stopped: RoomPost = {
  ...saved,
  deliveries: [{ thread: api.id, state: 'Failed', reason: 'Stopped' }],
}

test('a delivery reporting another question supersedes a final resend receipt', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(history, stopped)

      yield* play.click(resend)

      yield* play.expect(Locator.inside(first, Locator.text(/You stopped API/u))).toExist()

      play.root.setProps(askedAgain)

      yield* play.expect(question).toExist()
    }),
  ))

test('a delivery reporting another question wins over a late resend receipt', () =>
  runRoom(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const { play } = yield* mountRoom(history, stopped, release)

      yield* play.click(resend)

      play.root.setProps(askedAgain)

      yield* Deferred.succeed(release, undefined)

      yield* play.expect(resend).toBeDisabled(false)

      yield* play.expect(question).toExist()
    }),
  ))

const failed = () =>
  Effect.gen(function* () {
    const { play } = yield* mountRoom(props, new RoomError({ reason: 'TooLong' }))
    const message = { text: 'Keep me', mentions: [] }

    play.root.send(AppMessage.EditedRoomDraft({ key, message, base: null, caret: null }))

    play.root.send(AppMessage.SubmittedRoomPost({ key, post: RoomPostId.make('outgoing') }))

    yield* TestHost.settle

    play.root.setProps(off)

    return play
  })

test('a confirmed failure can be discarded while collaboration is off', () =>
  runRoom(
    Effect.gen(function* () {
      const play = yield* failed()

      yield* play.click(discard)

      expect(play.root.model()?.rooms.drafts[key]?.outgoing).toBeNull()

      yield* play.expect(retry).toBeAbsent()
    }),
  ))

test('read-only post actions explain the setting and work again once collaboration returns', () =>
  runRoom(
    Effect.gen(function* () {
      const play = yield* failed()

      for (const action of [edit, retry, resend]) {
        yield* play.expect(action).toBeDisabled()

        yield* play.expect(action).toHaveAttribute('aria-description', disabled)
      }

      play.root.setProps({ ...props, watched: { ...page, reconnecting: true } })

      yield* play.expect(retry).toHaveAttribute('aria-description', 'Waiting for the connection')

      yield* play.expect(resend).toHaveAttribute('aria-description', 'Waiting for the connection')

      play.root.setProps(props)

      yield* play.expect(retry).toBeDisabled(false)

      yield* play.expect(resend).toBeDisabled(false)

      yield* play.click(edit)

      expect(play.root.model()?.rooms.drafts[key]?.message.text).toBe('Keep me')
    }),
  ))

test.each([
  {
    reason: new WorkspaceError({ reason: 'Unavailable' }),
    text: 'Could not send it again. Try again.',
  },
  {
    reason: new RoomError({ reason: 'NotMember', threads: [api.id] }),
    text: 'API left the group. Remove the mention to post.',
  },
])(
  'a failed resend shows $text only until the next attempt or delivery of that post',
  ({ reason, text }) =>
    runRoom(
      Effect.gen(function* () {
        const { play } = yield* mountRoom(props, reason)

        yield* play.click(resend)

        yield* play.expect(Locator.inside(first, alert)).toHaveText(text)

        yield* play.expect(Locator.inside(second, alert)).toBeAbsent()

        yield* play.expect(resend).toBeDisabled(false)

        play.root.send(AppMessage.ResentRoomPost({ key, post: saved.id }))

        expect(play.root.model()?.rooms.resending).toBe(saved.id)
        expect(play.root.model()?.rooms.resends.map(({ error }) => error)).toEqual([null])

        yield* TestHost.settle

        yield* play.expect(Locator.inside(first, alert)).toHaveText(text)

        const changed: RoomPost = { ...saved, deliveries: [{ thread: api.id, state: 'Failed' }] }

        play.root.setProps({ ...props, watched: { ...page, posts: [changed, other] } })

        yield* play.expect(Locator.inside(first, alert)).toBeAbsent()

        yield* play.expect(resend).toBeDisabled(false)

        play.root.setProps(props)

        yield* play.expect(Locator.inside(first, alert)).toBeAbsent()
      }),
    ),
)

test('a resend reply lost after two delivery changes cannot put the old failure back', () =>
  runRoom(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const { play } = yield* mountRoom(props, 'Busy', release)

      yield* play.click(resend)

      yield* play.expect(resend).toBeDisabled()

      play.root.setProps({ ...props, watched: { ...page, posts: [sending, other] } })

      yield* play.expect(resend).toBeAbsent()

      play.root.setProps(props)

      yield* play.expect(resend).toBeDisabled()

      yield* Deferred.succeed(release, undefined)

      yield* play.expect(resend).toBeDisabled(false)

      yield* play.expect(Locator.inside(first, alert)).toBeAbsent()
    }),
  ))
