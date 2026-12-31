import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomId, RoomPostId } from '@harness/contracts/room'
import type { RoomFrame } from '@harness/contracts/room'
import { Deferred, Effect, Layer, Stream } from 'effect'

import { previewRooms } from './preview-rooms.ts'
import { previewWorkspace } from './preview-workspace.ts'
import { Rooms } from './rooms.ts'
import { run } from './scenario.test-utils.ts'
import { WorkspaceReader } from './workspace.ts'

const target = { project: 'serra-corretora', group: 'quotes' }
const services = Layer.merge(previewWorkspace, previewRooms(1_000_000))

test('the demo lists waiting members whose alerts open their session questions', () =>
  run(
    Effect.gen(function* () {
      const reader = yield* WorkspaceReader
      const workspace = yield* reader.readWorkspace()
      const id = ThreadId.make('plan-selection')
      const waiting = workspace.threads.find((thread) => thread.id === id)

      expect(workspace.preview).toBe(true)
      expect(workspace.rooms).toContainEqual(target)

      expect(waiting).toMatchObject({
        group: { id: 'quotes' },
        alert: { kind: 'Waiting', sequence: 1 },
      })

      const session = yield* reader.GetThreadSession({ id })

      expect(session.sequence).toBeGreaterThanOrEqual(1)
      expect(session.pendingQuestion?.questions[0]?.question).toBe('Which city should I use?')

      expect(
        yield* reader.GetThreadAlertPreviews({
          keys: [
            { id, sequence: 1, kind: 'Waiting' },
            { id, sequence: 2, kind: 'Waiting' },
          ],
        }),
      ).toEqual([{ id, sequence: 1, kind: 'Waiting', text: 'Which city should I use?' }])
    }).pipe(Effect.provide(services)),
  ))

test('demo watches and pages are scoped by project and cannot be changed', () =>
  run(
    Effect.gen(function* () {
      const rooms = yield* Rooms
      const other = { ...target, project: 'atlas-api' }

      const watch = (room: typeof target) =>
        rooms.watch(room).pipe(Stream.take(1), Stream.runCollect)

      expect(yield* watch(other)).toEqual([{ _tag: 'Off' }])

      expect(yield* Effect.flip(rooms.read({ ...other, limit: 2 }))).toMatchObject({
        reason: 'Off',
      })

      expect(
        yield* Effect.flip(
          rooms.post({
            ...target,
            room: RoomId.make('quotes'),
            post: RoomPostId.make('new'),
            mentions: [],
            text: 'Submit',
          }),
        ),
      ).toMatchObject({ reason: 'ReadOnly' })

      expect(
        yield* Effect.flip(
          rooms.change({
            ...target,
            action: { _tag: 'TurnOff', room: RoomId.make('quotes'), sequence: 0 },
          }),
        ),
      ).toMatchObject({ reason: 'ReadOnly' })

      expect(rooms.summaries).toEqual([
        { project: 'serra-corretora', group: 'quotes' },
        { project: 'vetor-jurimetria', group: 'courts' },
      ])

      const opened = yield* Deferred.make<RoomFrame>()

      const watching = yield* rooms.watch(target).pipe(
        Stream.runForEach((frame) => Deferred.succeed(opened, frame)),
        Effect.forkChild({ startImmediately: true }),
      )

      const frame = yield* Deferred.await(opened)

      const latest = yield* rooms.read({ ...target, limit: 50 })

      expect(watching.pollUnsafe()).toBeUndefined()
      expect(latest).toMatchObject({ total: 11, hasOlder: false })
      expect(frame).toMatchObject({ _tag: 'Opened', ...latest })

      const page = yield* rooms.read({ ...target, before: 4, limit: 2 })

      expect(page.hasOlder).toBe(true)
      expect(page.posts.map(({ sequence }) => sequence)).toEqual([2, 3])

      expect(
        frame._tag === 'Opened' &&
          frame.posts.flatMap(
            (post) => post.deliveries?.map((delivery) => delivery.reason ?? delivery.state) ?? [],
          ),
      ).toEqual([
        'Sent',
        'Question',
        'Left',
        'Stopped',
        'Withdrawn',
        'Checkout',
        'Settings',
        'Unavailable',
        'Sending',
      ])
    }).pipe(Effect.provide(services)),
  ))
