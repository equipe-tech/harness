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
import type {
  BoardFrame,
  BoardTarget,
  FinishedTasks,
  ReadFinishedTasks,
  TeamAudience,
} from '@harness/contracts/board-view'
import { InputId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type {
  ChangeRoom,
  PostToRoom,
  ReadRoomPosts,
  RoomAction,
  RoomChannel,
  RoomFailure,
  RoomFrame,
  RoomPage,
  RoomPost,
  RoomSummary,
} from '@harness/contracts/room'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Equal, Latch, Layer, Schedule, Semaphore, Stream } from 'effect'
import type { Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { boardChannels } from './board-channels.ts'
import type { ObservedBoard } from './board-channels.ts'
import { makeBoardFeed } from './board-feed.ts'
import { readFinishedTasks } from './board-view.ts'
import { jsonDigest } from './json-digest.ts'
import { RoomDelivery } from './room-delivery.ts'
import { makeRoomFeed, readableRoom } from './room-feed.ts'
import { makeRoomTools } from './room-tools.ts'
import { teamAudience } from './team-audience.ts'
import { pausedMembers, saveTeamLimit } from './team-limit.ts'
import { ThreadExecution } from './thread-execution.ts'
import { readOnly, roomFailure } from './workspace-unavailable.ts'

const disabledBoard = () => Stream.succeed<BoardFrame>({ _tag: 'Off' })

const makeRooms = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
  teamPlanning: boolean,
) {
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

  const channels = teamPlanning
    ? reader.withTransaction(
        roomSummaries(reader).pipe(Effect.flatMap((rooms) => boardChannels(reader, rooms))),
      )
    : roomSummaries(reader).pipe(
        Effect.map((rows) => ({ rows, observed: new Map<RoomId, ObservedBoard>() })),
      )

  const initial = yield* channels
  let summaries: ReadonlyArray<RoomChannel> = initial.rows
  let observed = initial.observed
  let generation = 0
  const syncing = yield* Semaphore.make(1)

  const pending = yield* Latch.make()

  const publish = (current: ReadonlyArray<RoomChannel>, onlyChannels = false) => {
    if (!Equal.equals(summaries, current)) {
      summaries = current

      execution.changes.publishWorkspace(onlyChannels ? 'Channels' : 'Interactive')
    }
  }

  const currentChannels = (rooms: ReadonlySet<RoomId>) =>
    syncing.withPermit(
      Effect.gen(function* () {
        const at = generation
        const current = yield* reader.withTransaction(boardChannels(reader, summaries, rooms))

        if (generation === at) {
          observed = new Map([
            ...Array.from(observed).filter(([room]) => !rooms.has(room)),
            ...current.observed,
          ])

          publish(current.rows, true)
        }
      }),
    )

  const boards = teamPlanning
    ? yield* makeBoardFeed(
        reader,
        execution.changes,
        syncing.withPermit(Effect.sync(() => observed)),
        currentChannels,
      )
    : undefined

  const reload = Effect.gen(function* () {
    const at = generation
    const current = yield* channels

    if (generation !== at) {
      return
    }

    pending.closeUnsafe()

    observed = current.observed

    publish(current.rows)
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

  const refresh = Effect.suspend(() => {
    generation++

    boards?.wake()

    return syncing.withPermit(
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
  })

  const requested = yield* Latch.make()

  yield* requested.await.pipe(
    Effect.andThen(requested.close),
    Effect.andThen(refresh),
    Effect.forever,
    Effect.forkScoped,
  )

  const setLimit = Effect.fnUntraced(
    function* (target: RoomSummary, action: Extract<RoomAction, { _tag: 'SetLimit' }>) {
      if (!teamPlanning) {
        return yield* new RoomError({ reason: 'Off' })
      }

      const objective = yield* writer.withTransaction(saveTeamLimit(writer, target, action))

      for (const { member } of yield* pausedMembers(writer, [action.room])) {
        yield* execution.resumeBelowLimit(member.thread).pipe(
          Effect.catch((error) =>
            Effect.logWarning('Could not continue a member below the team limit.', {
              id: member.thread,
              reason: error.reason,
            }),
          ),
        )
      }

      execution.changes.publishBoard({ objective })
    },
    Effect.uninterruptible,
    Effect.mapError(roomFailure),
  )

  const change = ({ action, ...target }: ChangeRoom) => {
    if (action._tag === 'SetLimit') {
      return setLimit(target, action)
    }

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
        Effect.mapError(roomFailure),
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
      Effect.mapError(roomFailure),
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
      Effect.mapError(roomFailure),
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
      .pipe(Effect.mapError(roomFailure))

  return {
    get summaries() {
      return summaries
    },
    change,
    post,
    read,
    watch: feed.watch,
    watchBoard: boards?.watch ?? disabledBoard,
    finishedTasks: (request: ReadFinishedTasks) =>
      teamPlanning
        ? reader
            .withTransaction(readFinishedTasks(reader, request))
            .pipe(Effect.mapError(roomFailure))
        : Effect.fail(new RoomError({ reason: 'Off' })),
    audience: (target: RoomSummary) =>
      reader.withTransaction(teamAudience(reader, target)).pipe(Effect.mapError(roomFailure)),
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
  watchBoard: disabledBoard,
  finishedTasks: readOnly,
  audience: readOnly,
  agent: readOnly,
  refresh: Effect.void,
  requestRefresh: Effect.void,
}

export class Rooms extends Context.Service<
  Rooms,
  {
    readonly summaries: ReadonlyArray<RoomChannel>
    readonly change: (request: ChangeRoom) => Effect.Effect<void, RoomFailure>
    readonly post: (request: PostToRoom) => Effect.Effect<RoomPost, RoomFailure>
    readonly read: (request: ReadRoomPosts) => Effect.Effect<RoomPage, RoomFailure>
    readonly watch: (request: RoomSummary) => Stream.Stream<RoomFrame, WorkspaceError>
    readonly watchBoard: (request: BoardTarget) => Stream.Stream<BoardFrame, WorkspaceError>
    readonly finishedTasks: (
      request: ReadFinishedTasks,
    ) => Effect.Effect<FinishedTasks, RoomFailure>
    readonly audience: (target: RoomSummary) => Effect.Effect<TeamAudience, RoomFailure>
    readonly agent: (
      identity: ToolCallIdentity,
      name: string,
      args: Schema.Json,
    ) => Effect.Effect<string, ToolFailure | WorkspaceError>
    readonly refresh: Effect.Effect<void>
    readonly requestRefresh: Effect.Effect<void>
  }
>()('@harness/server/Rooms') {
  static readonly layer = (database: string, authority: ThreadAuthority, teamPlanning = false) =>
    Layer.effect(Rooms, makeRooms(database, authority, teamPlanning)).pipe(
      Layer.provide([threadDatabaseReader(database), RoomDelivery.layer(database)]),
    )

  static readonly readOnly = Layer.succeed(Rooms, readOnlyRooms)

  static readonly preview = (layer: Layer.Layer<Rooms>) =>
    Layer.effect(
      Rooms,
      Effect.map(Rooms, (source) => ({
        ...readOnlyRooms,
        get summaries() {
          return source.summaries.map(({ project, group }) => ({ project, group }))
        },
        read: source.read,
        watch: source.watch,
      })),
    ).pipe(Layer.provide(layer))
}
