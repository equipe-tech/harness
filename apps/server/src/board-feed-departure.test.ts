import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { timed } from './room-delivery.fixture.ts'
import { TraceRetention } from './server-trace.ts'
import { planningServer } from './team-board.fixture.ts'
import { openedTeam } from './team-stop.fixture.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

type Team = Effect.Success<typeof openedTeam>

type Server = Effect.Success<ReturnType<typeof planningServer>>

const open = ({ rooms }: Server, { project, group, room, target }: Team) =>
  rooms
    .watchBoard({ project, group, room, member: target })
    .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption))

const holdRead = Effect.fnUntraced(function* <A, E>(query: string, read: Effect.Effect<A, E>) {
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const block: Statement.Transformer = (statement) =>
    statement.compile()[0].includes(query)
      ? Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(statement),
        )
      : Effect.succeed(statement)

  const fiber = yield* Effect.forkChild(
    read.pipe(Effect.provideService(Statement.CurrentTransformer, block)),
  )

  yield* Deferred.await(started)

  return { release: Deferred.succeed(release, undefined), result: Fiber.join(fiber) }
})

test('project removal suppresses an opening frame even while a previous channel refresh holds the lock', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* openedTeam

      yield* team.store.append(team.source, ended(team.plan('open').runId))

      yield* Effect.gen(function* () {
        const server = yield* planningServer(team, [])
        const { rooms, catalog } = server
        const earlier = yield* holdRead('MIN(t.id) AS member', rooms.refresh)
        const initial = yield* holdRead('SELECT body AS task', open(server, team))

        yield* catalog.removeProject(team.project, 1)

        const refresh = yield* Effect.forkChild(rooms.refresh, { startImmediately: true })

        yield* initial.release

        yield* TestClock.adjust('100 millis')

        const frame = yield* initial.result

        yield* earlier.release

        yield* earlier.result

        yield* Fiber.join(refresh)

        expect(frame).toEqual({ _tag: 'Off' })
        expect(rooms.summaries).toEqual([])
      }).pipe(Effect.provide(threadDatabaseWorkers(team.database)))
    }),
  ))

const cleanup = Effect.fnUntraced(function* (server: Server, team: Team) {
  const closing = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const { authority } = server
  const catalog = Layer.succeed(ThreadCatalog, server.catalog)

  const execution = Layer.succeed(ThreadExecution, {
    ...server.execution,
    closeCommandSessions: () =>
      Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(resume))),
  })

  const services = Layer.merge(threadArchiveLayer(authority), threadDeletionLayer(authority)).pipe(
    Layer.provide([
      execution,
      catalog,
      worktreeReclaimLayer(() => team.directory).pipe(Layer.provide(catalog)),
      Layer.succeed(TraceRetention, { forgetThreads: () => Effect.void }),
      BunServices.layer,
    ]),
  )

  const context = yield* Layer.build(services)
  const archive = Context.get(context, ThreadArchive)
  const deletion = Context.get(context, ThreadDeletion)
  const { target } = team

  return {
    archive: archive.archive(target).pipe(Effect.asVoid),
    delete: deletion.impact(target).pipe(
      Effect.flatMap((impact) => deletion.remove(target, impact)),
      Effect.asVoid,
    ),
    closing: Deferred.await(closing),
    resume: Deferred.succeed(resume, undefined),
  }
})

test.each(['archive', 'delete'] as const)(
  '%s stops the Board view when membership ends, before command cleanup finishes',
  (action) =>
    timed(
      Effect.gen(function* () {
        const team = yield* openedTeam

        yield* Effect.gen(function* () {
          const server = yield* planningServer(team, [])
          const steps = yield* cleanup(server, team)
          const initial = yield* holdRead('SELECT body AS task', open(server, team))
          const departure = yield* Effect.forkChild(steps[action])

          yield* steps.closing

          yield* initial.release

          yield* TestClock.adjust('100 millis')

          const result = yield* initial.result

          yield* steps.resume

          yield* Fiber.join(departure)

          expect(result).toEqual({ _tag: 'Off' })
        }).pipe(Effect.provide(threadDatabaseWorkers(team.database)))
      }),
    ),
)
