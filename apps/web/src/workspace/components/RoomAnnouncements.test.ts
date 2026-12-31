import { expect, test } from 'bun:test'

import { RoomId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { AppMessage } from '../../app-state.ts'
import { asking, mountRoom, roomProps, runRoom, target } from '../../App.room-questions.fixture.ts'
import { post } from '../../room-post.fixture.ts'
import { openPage, roomId } from '../../room-posts.fixture.ts'
import { roomKey } from '../room-panel.ts'
import type { WatchedRoom } from '../services/RoomWatch.ts'

const api = asking('API', 2)
const idle: ThreadDetail = { ...api, status: 'Idle', alert: null }
const parent = { ...asking('Parent', 0), status: idle.status, alert: null }
const props = roomProps(parent, [idle, parent])
const speech = HtmlLocator.role('status')
const posts = HtmlLocator.role('list', { name: 'Posts' })

const status = Locator.inside(
  HtmlLocator.role('complementary'),
  Locator.and(speech, Locator.not(Locator.inside(posts, speech))),
)

const update = (watched: WatchedRoom) => ({ ...props, watched })

const agent = (sequence: number): RoomPost => ({
  ...post(sequence),
  author: { _tag: 'Thread', thread: api.id },
})

const page = (...posts: Array<RoomPost>) =>
  openPage({
    room: roomId,
    posts,
    hasOlder: true,
    total: posts.at(-1)?.sequence ?? 0,
  })

const nextBatch = TestClock.adjust('3 seconds').pipe(Effect.andThen(TestHost.settle))

const timed = (deadline: number, room = roomId) =>
  ({
    ...openPage({ room, posts: [], hasOlder: false, total: 0 }),
    settings: {
      collaboration: true,
      budget: { preset: 'autonomous', used: 2, limit: 512, deadline },
    },
  }) satisfies WatchedRoom

test('the first clock sample is silent and only later pause transitions in the same connected room speak', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom({
        ...update(timed(10)),
        initial: { ...props.initial, sidebarNow: null },
      })

      play.root.send(AppMessage.UpdatedSidebarTime({ now: 10 }))

      yield* TestHost.settle

      yield* play.expect(status).toHaveText('')

      const replacement = RoomId.make('replacement')

      play.root.setProps(update(timed(20, replacement)))

      yield* TestHost.settle

      yield* play.expect(status).toHaveText('')

      play.root.setProps(update({ ...timed(20, replacement), reconnecting: true }))

      yield* TestHost.settle

      play.root.setProps(update(timed(10, replacement)))

      yield* TestHost.settle

      yield* play.expect(status).toHaveText('')

      play.root.setProps(update(timed(20, replacement)))

      yield* play.expect(status).toHaveText('The room continues.')

      play.root.send(AppMessage.UpdatedSidebarTime({ now: 20 }))

      yield* play.expect(status).toHaveText('The room is paused.')
    }),
  ))

test('announces a new question before the batch of new member posts, excluding replays, old rows and user posts', () =>
  runRoom(
    Effect.gen(function* () {
      const initial = page(agent(2))
      const { play } = yield* mountRoom(update(initial))

      yield* nextBatch

      yield* play.expect(status).toHaveText('')

      const arrived = page(agent(2), post(3), agent(4))

      play.root.setProps(update(arrived))

      yield* TestHost.settle

      play.root.setProps(update({ ...arrived, reconnecting: true }))

      yield* TestHost.settle

      const rejoined = page(agent(1), agent(2), post(3), agent(4), agent(5))

      play.root.setProps({ ...roomProps(parent, [api, parent]), watched: rejoined })

      yield* play.expect(status).toHaveText('API has a question.')

      yield* nextBatch

      yield* play.expect(status).toHaveText('2 new posts')

      const spoken = play.root.get(status)
      const content = spoken._tag === 'Element' && spoken.children[0]

      play.root.setProps({ ...roomProps(parent, [api, parent]), watched: page(agent(5), post(6)) })

      yield* TestHost.settle

      yield* nextBatch

      yield* play.expect(status).toHaveText('2 new posts')

      expect(spoken._tag === 'Element' && spoken.children[0]).toBe(content)
    }),
  ))

test('a missed post names its author even when the author has left the group', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(update(page()))
      const { group: _group, ...former } = idle

      play.root.setProps({ ...roomProps(parent, [former, parent]), watched: page(agent(1)) })

      yield* TestHost.settle

      yield* nextBatch

      yield* play.expect(status).toHaveText('New post from API')
    }),
  ))

test('a later post from the same member changes the live region even when the words repeat', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(update(page()))

      play.root.setProps(update(page(agent(1))))

      yield* TestHost.settle

      yield* nextBatch

      yield* play.expect(status).toHaveText('New post from API')

      const spoken = play.root.get(status)
      const content = spoken._tag === 'Element' && spoken.children[0]

      play.root.setProps(update(page(agent(1), agent(2))))

      yield* TestHost.settle

      yield* nextBatch

      yield* play.expect(status).toHaveText('New post from API')

      expect(play.root.get(status)).toBe(spoken)
      expect(spoken._tag === 'Element' && spoken.children[0]).not.toBe(content)
    }),
  ))

test.each([false, true])(
  'replacement cancels the previous room batch and starts silently (pending: %s)',
  (pending) =>
    runRoom(
      Effect.gen(function* () {
        const { play } = yield* mountRoom(update(page(agent(pending ? 2 : 3))))
        const room = RoomId.make('replacement')

        if (pending) {
          play.root.setProps(update(page(agent(3))))

          yield* TestHost.settle
        }

        const next = openPage({ room, posts: [agent(4), agent(5)], total: 5, hasOlder: true })

        play.root.setProps(update(next))

        yield* TestHost.settle

        yield* nextBatch

        yield* play.expect(status).toHaveText('')

        play.root.setProps(update({ ...next, posts: [...next.posts, agent(6)], total: 6 }))

        yield* TestHost.settle

        yield* nextBatch

        yield* play.expect(status).toHaveText('New post from API')
      }),
    ),
)

test('turning off elsewhere cancels speech for pending posts and does not repeat on reconnect', () =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom(update(page()))

      play.root.setProps(update(page(agent(1))))

      yield* TestHost.settle

      play.root.setProps(update({ _tag: 'Off' }))

      yield* play.expect(status).toHaveText('The room was turned off.')

      const spoken = play.root.get(status)
      const content = spoken._tag === 'Element' && spoken.children[0]

      play.root.setProps(update({ _tag: 'Off', reconnecting: true }))

      yield* TestHost.settle

      play.root.setProps(update({ _tag: 'Off' }))

      yield* nextBatch

      yield* play.expect(status).toHaveText('The room was turned off.')

      expect(spoken._tag === 'Element' && spoken.children[0]).toBe(content)
    }),
  ))

const turningOff = () => {
  const { initial } = props
  const key = roomKey(target)

  return mountRoom({
    ...update(page()),
    initial: {
      ...initial,
      rooms: {
        ...initial.rooms,
        turningOff: key,
        changes: {
          [key]: {
            request: 1,
            action: { _tag: 'TurnOff', room: roomId, sequence: 0 },
            error: null,
          },
        },
      },
    },
  })
}

const receive = AppMessage.SettledRoomChange({ key: roomKey(target), request: 1, error: null })

test.each([false, true])('a local turn off stays silent (receipt first: %s)', (receipt) =>
  runRoom(
    Effect.gen(function* () {
      const { play } = yield* turningOff()

      if (receipt) {
        play.root.send(receive)

        yield* TestHost.settle
      }

      play.root.setProps(update({ _tag: 'Off' }))

      yield* TestHost.settle

      yield* play.expect(status).toHaveText('')
    }),
  ),
)

test.each([
  { receipt: false, pending: 1 },
  { receipt: true, pending: 0 },
])(
  'a turn off never silences the closure of a replacement (receipt first: $receipt)',
  ({ receipt, pending }) =>
    runRoom(
      Effect.gen(function* () {
        const { play } = yield* turningOff()

        play.root.setProps(update({ ...page(), room: RoomId.make('replacement') }))

        yield* TestHost.settle

        if (receipt) {
          play.root.send(receive)

          yield* TestHost.settle
        }

        expect(Object.keys(play.root.model()?.rooms.changes ?? {})).toHaveLength(pending)

        play.root.setProps(update({ _tag: 'Off' }))

        yield* play.expect(status).toHaveText('The room was turned off.')
      }),
    ),
)

test('only a member whose form was open announces a closure on another surface', () =>
  runRoom(
    Effect.gen(function* () {
      const billing = asking('Billing', 1)

      const { play } = yield* mountRoom(roomProps(parent, [api, billing, parent]))

      yield* play.expect(status).toHaveText('')

      play.root.setProps(
        roomProps(parent, [api, { ...billing, status: 'Running', alert: null }, parent]),
      )

      yield* play.expect(status).toHaveText('')

      play.root.setProps(props)

      yield* play.expect(status).toHaveText('The question from API is closed.')
    }),
  ))
