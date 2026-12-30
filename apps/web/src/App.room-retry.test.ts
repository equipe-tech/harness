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
      const sending: RoomPost = { ...saved, deliveries: [{ thread: api.id, state: 'Sending' }] }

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
