import { expect, test } from 'bun:test'

import type { RoomPost } from '@harness/contracts/room'
import { Effect, Schema } from 'effect'
import { Locator, TestHost } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { asking, mountRoom, roomProps, runRoom, target } from './App.room-questions.fixture.ts'
import { post } from './room-post.fixture.ts'
import { openPage } from './room-posts.fixture.ts'
import { roomKey } from './workspace/room-panel.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'

const member = asking('API', 1)
const props = roomProps(member, [member])
const { initial } = props
const key = roomKey(target)
const first = openPage({ total: 5, hasOlder: true, posts: [post(5)] })
const empty = openPage({ total: 0, hasOlder: false, posts: [] })

const older = {
  key,
  before: 5,
  status: 'Idle',
  hasMore: true,
  posts: [post(4)],
} satisfies AppModel['rooms']['older']

const given = (watched: WatchedRoom, rooms = initial.rooms) => ({
  ...props,
  initial: { ...initial, rooms },
  watched,
})

const sent = post(6)

const connection = (...posts: Array<RoomPost>) =>
  openPage({ posts, total: posts.at(-1)?.sequence ?? 0, hasOlder: true })

const failedSend = (reason: 'Unavailable' | 'Busy') =>
  Effect.gen(function* () {
    const { play } = yield* mountRoom(given(first), reason)

    play.root.send(
      AppMessage.EditedRoomDraft({
        key,
        base: null,
        message: { text: sent.text, mentions: [] },
        caret: null,
      }),
    )

    play.root.send(AppMessage.SubmittedRoomPost({ key, post: sent.id }))

    yield* TestHost.settle

    const outgoing = () => play.root.model()?.rooms.drafts[key]?.outgoing

    expect(outgoing()).toMatchObject({ status: 'Failed', reason: { reason }, unconfirmed: true })

    const change = (page: WatchedRoom) =>
      Effect.gen(function* () {
        play.root.setProps(given(page))

        yield* TestHost.settle
      })

    const reconnect = (page: WatchedRoom) =>
      Effect.gen(function* () {
        yield* change({ ...first, reconnecting: true })

        yield* change(page)
      })

    return { outgoing, change, reconnect }
  })

test('a failed read on a healthy connection cannot reuse the page from before submission; a later echo wins', () =>
  runRoom(
    Effect.gen(function* () {
      const { outgoing, change, reconnect } = yield* failedSend('Unavailable')

      yield* change({ ...first, total: 6, posts: [post(5), { ...post(7), sequence: 6 }] })

      expect(outgoing()?.unconfirmed).toBe(true)

      yield* reconnect(connection(post(7)))

      expect(outgoing()?.unconfirmed).toBe(true)

      yield* reconnect(connection(sent, post(7)))

      expect(outgoing()).toBeNull()
    }),
  ))

test.each([connection({ ...post(7), sequence: 6 }), empty])(
  'a new connection unlocks editing for a missing post at total $total, and a late echo still wins',
  (proof) =>
    runRoom(
      Effect.gen(function* () {
        const { outgoing, change, reconnect } = yield* failedSend('Busy')

        yield* reconnect(proof)

        expect(outgoing()?.unconfirmed).toBe(false)

        yield* change({ ...proof, total: 7, posts: [...proof.posts, { ...sent, sequence: 7 }] })

        expect(outgoing()).toBeNull()
      }),
    ),
)

test('a live total retires only the receipts the stream passed, then leaving the room drops its remaining pages', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(
        given(first, {
          ...initial.rooms,
          older,
          accepted: { [key]: [post(5), sent] },
        }),
      )

      expect(play.root.model()?.rooms.accepted).toEqual({ [key]: [sent] })
      expect(play.root.model()?.rooms.older).toEqual(older)

      play.root.send(AppMessage.OpenedWorkerOverview())

      yield* TestHost.settle

      expect(play.root.model()?.rooms.accepted).toEqual({})
      expect(play.root.model()?.rooms.older).toBeNull()
    }),
  ))

test('turning off discards older pages even without receipts and fires just once across a reconnect until reopening', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(given(first, { ...initial.rooms, older }))
      const off = given({ _tag: 'Off' })

      const caught = () =>
        play.root
          .log()
          .flatMap((entry) =>
            entry._tag === 'Update' && Schema.is(AppMessage.cases.CaughtUpRoom)(entry.message)
              ? [entry.message.total]
              : [],
          )

      play.root.setProps(off)

      yield* TestHost.settle

      expect(play.root.model()?.rooms.older).toBeNull()

      play.root.setProps(given({ _tag: 'Off', reconnecting: true }))

      yield* TestHost.settle

      play.root.setProps(off)

      yield* TestHost.settle

      expect(caught()).toEqual([null])

      play.root.setProps(given(empty))

      yield* TestHost.settle

      play.root.setProps(off)

      yield* TestHost.settle

      expect(caught()).toEqual([null, null])
    }),
  ))

test('changing tabs drops older posts even when there are no receipts and does not touch unrelated state', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(given(first, { ...initial.rooms, older, unfolded: true }))

      play.root.send(AppMessage.DroppedOlderPosts({ key: 'elsewhere' }))

      expect(play.root.model()?.rooms.older).toEqual(older)

      play.root.send(AppMessage.OpenedWorkerOverview())

      yield* TestHost.settle

      expect(play.root.model()?.rooms).toMatchObject({ older: null, unfolded: true })
    }),
  ))

test('switching composers gives the thread and the room alternating focus, ahead of a remembered side chat', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom({
        ...given(first),
        initial: {
          ...initial,
          workerPanel: {
            ...initial.workerPanel,
            sideChat: { parent: member.id, id: asking('Side', 0).id },
          },
        },
      })

      play.root.send(AppMessage.SwitchedChat())

      expect(play.root.model()?.workerPanel).toMatchObject({
        view: 'Room',
        open: true,
        composer: 'Parent',
      })

      play.root.send(AppMessage.SwitchedChat())

      expect(play.root.model()?.workerPanel).toMatchObject({
        view: 'Room',
        composer: 'Room',
        claimsFocus: true,
      })
    }),
  ))

test('returning to the thread closes a room that covers it', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom({
        ...given(first),
        initial: { ...initial, overlaidPanel: true },
      })

      play.root.send(AppMessage.SwitchedChat())

      expect(play.root.model()?.workerPanel).toMatchObject({ open: false, composer: 'Parent' })
    }),
  ))

test('a delivered older row survives a new page but the next unconfirmed delivery does not', () =>
  runRoom(
    Effect.gen(function* () {
      const saved: RoomPost = { ...post(4), deliveries: [{ thread: member.id, state: 'Question' }] }
      const history = { ...older, posts: [saved] }
      const { play } = yield* mountRoom(given(first, { ...initial.rooms, older: history }))

      const delivered = (state: 'Sent' | 'Sending', generation?: number) =>
        given({
          ...first,
          ...(generation !== undefined && { generation }),
          olderDeliveries: [
            { _tag: 'Delivered', post: saved.id, deliveries: [{ thread: member.id, state }] },
          ],
        })

      play.root.setProps(delivered('Sent'))

      yield* play.expect(Locator.text('Sent to API.')).toExist()

      play.root.setProps(given({ ...first, generation: 1 }))

      yield* play.expect(Locator.text('Sent to API.')).toExist()

      play.root.setProps(delivered('Sending', 1))

      yield* play.expect(Locator.text('Waiting to reach API…')).toExist()

      play.root.setProps(given({ ...first, generation: 2 }))

      yield* play.expect(Locator.attr('aria-posinset', '4')).toBeAbsent()

      expect(play.root.model()?.rooms.older).toBeNull()
    }),
  ))
