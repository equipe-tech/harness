import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId, RoomPostId } from '@harness/contracts/room'
import { Deferred, Effect, Fiber, Layer } from 'effect'

import { workspaceHttp, workspaceRequests } from '../workspace-rpc.test-utils.ts'
import { CheckRoomPost, PostToRoom, roomCommandLayer } from './room-commands.ts'
import { WorkspaceClient } from './services/WorkspaceClient.ts'

const requests = workspaceRequests('PostToRoom', 'ReadRoomPosts')

test('checking a post waits only for its own room and a refusal keeps the missing member', async () => {
  const target = { project: '/work', group: 'release' }
  const missing = ThreadId.make('api')
  const reads: Array<string> = []
  const started = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const commands = roomCommandLayer.pipe(
    Layer.provide(WorkspaceClient.layer),
    Layer.provide(workspaceHttp(requests)),
    Layer.provide(
      requests.toLayer({
        PostToRoom: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.fail(new RoomError({ reason: 'NotMember', threads: [missing] }))),
          ),
        ReadRoomPosts: ({ group }) =>
          Effect.sync(() => {
            reads.push(group)

            return { room: RoomId.make(group), posts: [], hasOlder: false, total: 0 }
          }),
      }),
    ),
  )

  await Effect.gen(function* () {
    const post = PostToRoom.make({
      ...target,
      room: RoomId.make('release'),
      post: RoomPostId.make('first'),
      text: 'Ready',
      mentions: [],
    })

    const posted = yield* Effect.forkScoped(Effect.flip(post.effect))

    yield* Deferred.await(started)

    const check = yield* Effect.forkScoped(CheckRoomPost.make(target).effect, {
      startImmediately: true,
    })

    yield* CheckRoomPost.make({ ...target, group: 'design' }).effect

    expect(reads).toEqual(['design'])

    yield* Deferred.succeed(release, undefined)

    expect(yield* Fiber.join(posted)).toMatchObject({ reason: 'NotMember', threads: ['api'] })

    yield* Fiber.join(check)

    expect(reads).toEqual(['design', 'release'])
  }).pipe(Effect.provide(commands), Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)
})
