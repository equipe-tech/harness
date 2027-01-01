import {
  roomPage,
  roomSummaries,
  savePostOfUser,
  turnOffRoom,
  turnOnRoom,
} from '@harness/agent-loop/room-posts'
import { setRoomBudget } from '@harness/agent-loop/room-wakes'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import type { ToolCallIdentity, ToolFailure } from '@harness/agent-loop/tool-registry'
import { InputId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type {
  ChangeRoom,
  PostToRoom,
  ReadRoomPosts,
  RoomFailure,
  RoomFrame,
  RoomPage,
  RoomPost,
  RoomSummary,
} from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Equal, Latch, Layer, Schedule, Semaphore, Stream } from 'effect'
import type { Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { jsonDigest } from './json-digest.ts'
import { RoomDelivery } from './room-delivery.ts'
import { makeRoomFeed, readableRoom } from './room-feed.ts'
import { makeRoomTools } from './room-tools.ts'
import { ThreadExecution } from './thread-execution.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

const translate = (error: { readonly _tag: string }): RoomFailure =>
  error instanceof RoomError || error instanceof WorkspaceError ? error : unavailable()

const makeRooms = Effect.fnUntraced(function* (database: string, authority: ThreadAuthority) {
  const execution = yield* ThreadExecution
  const delivery = yield* RoomDelivery
  const scope = yield* Effect.scope
  const reader = yield* SqlClient.SqlClient

  const writer = Context.get(
    yield* Layer.build(threadDatabaseWriter(database)),
    SqlClient.SqlClient,
  )

  const feed = makeRoomFeed(reader)

  yield* delivery.subscribe(feed.wake)

  const watches = execution.watches?.rooms

  if (watches) {
    yield* watches.subscribe(feed.wake)
  }

  let summaries = yield* roomSummaries(reader)
  const syncing = yield* Semaphore.make(1)

  const pending = yield* Latch.make()

  const reload = Effect.gen(function* () {
    const current = yield* roomSummaries(reader)

    pending.closeUnsafe()

    if (!Equal.equals(summaries, current)) {
      summaries = current

      execution.changes.publishWorkspace()
    }
  })

  const retry = syncing.withPermit(Effect.suspend(() => (pending.isOpen() ? reload : Effect.void)))

  yield* pending.await.pipe(
    Effect.andThen(Effect.sleep('100 millis')),
    Effect.andThen(
      retry.pipe(
        Effect.retry(
          Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('30 seconds')]),
        ),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  )

  const refresh = syncing.withPermit(
    Effect.sync(() => {
      feed.wake()

      watches?.released()

      execution.changes.recheckBoard('Retired')
    }).pipe(
      Effect.andThen(reload),
      Effect.catch(() =>
        pending.open.pipe(Effect.andThen(Effect.logWarning('Could not refresh rooms.'))),
      ),
    ),
  )

  const requested = yield* Latch.make()

  yield* requested.await.pipe(
    Effect.andThen(requested.close),
    Effect.andThen(refresh),
    Effect.forever,
    Effect.forkScoped,
  )

  const change = ({ action, ...target }: ChangeRoom) => {
    if (action._tag === 'SetBudget') {
      return setRoomBudget(writer, target, action).pipe(
        Effect.tap(({ met }) =>
          Effect.sync(() => {
            feed.wake(action.room)

            watches?.saved(action.room, met)

            execution.changes.recheckBoard({ room: action.room })
          }),
        ),
        Effect.asVoid,
        Effect.uninterruptible,
        Effect.mapError(translate),
      )
    }

    return (
      action._tag === 'TurnOn'
        ? turnOnRoom(writer, target)
        : turnOffRoom(writer, { ...target, room: action.room }, action.sequence)
    ).pipe(
      Effect.flatMap(({ changed }) =>
        changed || action._tag === 'TurnOn' ? refresh : Effect.void,
      ),
      Effect.uninterruptible,
      Effect.mapError(translate),
    )
  }

  const handoff = Effect.fnUntraced(function* ({
    room,
    post,
    repeated,
    receivers,
    recipients,
    met,
  }: Effect.Success<ReturnType<typeof savePostOfUser>>) {
    feed.wake(room, repeated && recipients.length ? post.id : undefined)

    watches?.saved(room, met)

    execution.changes.recheckBoard({ room })

    for (const thread of receivers) {
      yield* Effect.forkIn(execution.signalRead(thread), scope)
    }

    yield* delivery.deliver(recipients)
  })

  const post = (request: PostToRoom) =>
    savePostOfUser(writer, request, (thread) =>
      InputId.make('room:' + jsonDigest([request.post, thread])),
    ).pipe(
      Effect.tap(handoff),
      Effect.uninterruptible,
      Effect.map(({ post }) => post),
      Effect.mapError(translate),
    )

  const read = (request: ReadRoomPosts) =>
    reader
      .withTransaction(
        Effect.gen(function* () {
          const log = yield* readableRoom(reader, request)

          if (!log) {
            return yield* new RoomError({ reason: 'Off' })
          }

          return yield* roomPage(reader, log, request)
        }),
      )
      .pipe(Effect.mapError(translate))

  return {
    get summaries() {
      return summaries
    },
    change,
    post,
    read,
    watch: feed.watch,
    agent: makeRoomTools(reader, writer, authority, handoff),
    refresh,
    requestRefresh: Effect.asVoid(requested.open),
  }
})

const readOnlyRooms = {
  summaries: [],
  change: readOnly,
  post: readOnly,
  read: readOnly,
  watch: () => Stream.fromEffect(readOnly()),
  agent: readOnly,
  refresh: Effect.void,
  requestRefresh: Effect.void,
}

export class Rooms extends Context.Service<
  Rooms,
  {
    readonly summaries: ReadonlyArray<RoomSummary>
    readonly change: (request: ChangeRoom) => Effect.Effect<void, RoomFailure>
    readonly post: (request: PostToRoom) => Effect.Effect<RoomPost, RoomFailure>
    readonly read: (request: ReadRoomPosts) => Effect.Effect<RoomPage, RoomFailure>
    readonly watch: (request: RoomSummary) => Stream.Stream<RoomFrame, WorkspaceError>
    readonly agent: (
      identity: ToolCallIdentity,
      name: string,
      args: Schema.Json,
    ) => Effect.Effect<string, ToolFailure | WorkspaceError>
    readonly refresh: Effect.Effect<void>
    readonly requestRefresh: Effect.Effect<void>
  }
>()('@harness/server/Rooms') {
  static readonly layer = (database: string, authority: ThreadAuthority) =>
    Layer.effect(Rooms, makeRooms(database, authority)).pipe(
      Layer.provide([threadDatabaseReader(database), RoomDelivery.layer(database)]),
    )

  static readonly readOnly = Layer.succeed(Rooms, readOnlyRooms)

  static readonly preview = (layer: Layer.Layer<Rooms>) =>
    Layer.effect(
      Rooms,
      Effect.map(Rooms, (source) => ({
        ...readOnlyRooms,
        get summaries() {
          return source.summaries
        },
        read: source.read,
        watch: source.watch,
      })),
    ).pipe(Layer.provide(layer))
}
