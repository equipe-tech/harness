import { expect, test } from 'bun:test'

import { RoomError, RoomPostId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { asking, mountRoom, roomProps, runRoom, target } from './App.room-questions.fixture.ts'
import { button } from './button-locator.fixture.ts'
import { post } from './room-post.fixture.ts'
import { openPage } from './room-posts.fixture.ts'
import { roomKey } from './workspace/room-panel.ts'

const api = asking('API', 1)
const saved: RoomPost = { ...post(1), deliveries: [{ thread: api.id, state: 'Question' }] }

const other = {
  ...saved,
  id: post(2).id,
  sequence: 2,
  deliveries: [{ thread: api.id, state: 'Failed' }],
} satisfies RoomPost

const page = openPage({ posts: [saved, other], hasOlder: false, total: 2 })
const props = { ...roomProps(api, [api]), watched: page }
const key = roomKey(target)
const off = { ...props, watched: { ...page, settings: { collaboration: false } } }
const first = Locator.attr('aria-posinset', '1')
const second = Locator.attr('aria-posinset', '2')
const resend = Locator.inside(first, button('Send again'))
const alert = HtmlLocator.role('alert')
const retry = button('Retry')
const edit = button('Edit')
const discard = button('Discard')
const disabled = '"Let agents work with other threads" is off, so nobody can post here.'

const recent = openPage({ posts: [other], total: 2, hasOlder: true })
const reconnected = { ...recent, generation: 1 }

const history = {
  ...props,
  initial: {
    ...props.initial,
    rooms: {
      ...props.initial.rooms,
      older: { key, before: 2, posts: [saved], hasMore: false, status: 'Idle' },
    },
  },
  watched: recent,
} satisfies typeof props

const prefix = { ...page, firstPage: recent.firstPage, generation: 1 }
const sent: RoomPost = { ...saved, deliveries: [{ thread: api.id, state: 'Sent' }] }
const sending: RoomPost = { ...saved, deliveries: [{ thread: api.id, state: 'Sending' }] }

const heldPosts = [
  { source: 'older page', initial: history, restored: reconnected },
  { source: 'stream prefix', initial: props, restored: prefix },
]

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

        yield* play.expect(Locator.inside(first, Locator.text('Sent to API.'))).toExist()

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
        const { play } = yield* mountRoom(initial, 'Unavailable', undefined, {
          posts: [sent],
          total: 2,
          hasOlder: false,
        })

        yield* play.click(resend)

        yield* play.expect(Locator.inside(first, alert)).toExist()

        play.root.setProps({ ...initial, watched: restored })

        yield* play.expect(first).toBeAbsent()

        play.root.send(AppMessage.RequestedOlderPosts({ key, before: 2 }))

        yield* play.expect(Locator.inside(first, Locator.text('Sent to API.'))).toExist()

        expect(play.root.model()?.rooms.resends).toEqual([])
      }),
    ),
)

test('a definite resend refusal keeps the older row and its error after reconnect', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(history, new RoomError({ reason: 'CollaborationOff' }))

      yield* play.click(resend)

      play.root.setProps({ ...history, watched: reconnected })

      yield* play.expect(Locator.inside(first, alert)).toHaveText(disabled)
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

        const { play } = yield* mountRoom(initial, result, release, {
          posts: [sent],
          total: 2,
          hasOlder: false,
        })

        yield* play.click(resend)

        play.root.setProps({ ...initial, watched: restored })

        yield* Deferred.succeed(release, undefined)

        yield* play.expect(first).toBeAbsent()

        yield* play.expect(second).toExist()

        play.root.send(AppMessage.RequestedOlderPosts({ key, before: 2 }))

        yield* play.expect(Locator.inside(first, Locator.text('Sent to API.'))).toExist()

        expect(play.root.model()?.rooms.resends).toEqual([])

        play.root.setProps({
          ...initial,
          watched: openPage({ posts: [post(71)], total: 71, hasOlder: true }),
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

const refreshed = {
  ...props,
  watched: {
    ...openPage({
      posts: [{ ...saved, deliveries: [{ thread: api.id, state: 'Question' }] }, other],
      total: 2,
      hasOlder: false,
    }),
    generation: 1,
  },
}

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

      play.root.setProps({
        ...props,
        watched: {
          ...openPage({ posts: [sent, other], total: 2, hasOlder: false }),
          generation: 2,
        },
      })

      yield* play.expect(Locator.inside(first, alert)).toBeAbsent()

      expect(play.root.model()?.rooms.resends).toEqual([])
    }),
  ))

const question = Locator.inside(first, Locator.text(/API has an open question/u))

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
