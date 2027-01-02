import { scopeAllows, sendNoticeName } from '@harness/agent-loop/coordination-tools'
import {
  coordinationScope,
  startedByUser,
  unattendedRequests,
} from '@harness/agent-loop/run-authority'
import {
  boardName,
  invitePeerName,
  planBoardName,
  workBoardName,
  ThreadCoordination,
  WaitThread,
} from '@harness/agent-loop/thread-coordination'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { isInvitation } from '@harness/agent-loop/thread-requests'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Schema, Semaphore, Schedule } from 'effect'
import { SqlClient } from 'effect/sql'

import type { NoticeDelivery } from './agent-delivery.ts'
import { boardPlanning, coordinationAccess, planningFailure } from './board-planning.ts'
import { makeBoardReports } from './board-reports.ts'
import { confirmBoardWake, makeBoardChanges, startBoardWakes } from './board-wakes.ts'
import { makeCoordinationOperations } from './coordination-operations.ts'
import { invitationAccess } from './invitation-run.ts'
import { outcomeText } from './outcome-delivery.ts'
import { peerProposals } from './peer-proposal.ts'
import { trackRequest } from './request-delivery.ts'
import type { DeliveryServices } from './request-delivery.ts'
import { planRequest, recordedOutcome, recordedRequest, requestId } from './request-intent.ts'
import type { Policy } from './request-intent.ts'
import { makeRequestTracker } from './request-reconciliation.ts'
import type { RequestTracker } from './request-reconciliation.ts'
import { Rooms } from './rooms.ts'
import { makeTeamBoard } from './team-board.ts'
import { makeTeamEnding } from './team-ending.ts'
import { makeTeamStop, TeamStop } from './team-stop.ts'
import { ThreadArchive } from './thread-archive.ts'
import { storedThread } from './thread-attempt.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { makeNoticeSender } from './thread-notices.ts'
import { ThreadOrganization } from './thread-organization.ts'

const unavailable = () =>
  new ToolFailure({ message: 'Thread request unavailable or not permitted.' })

const invalidRequest = () =>
  new ToolFailure({ message: 'Unknown thread request. Use a request ID returned to this thread.' })

const receipt = ({ request, target, create, notify }: ThreadRequest) =>
  JSON.stringify({
    request,
    input: request,
    thread: target,
    status: 'queued',
    ...(create && {
      note: 'This receipt does not confirm that the thread started. Check its outcome or status before you report it as started.',
    }),
    ...(notify && {
      next: 'Queued, not read yet. Finish independent work, then end your turn. Harness wakes you with the outcome. Do not poll or send this again.',
    }),
  })

const waitForRequest = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  source: ThreadId,
  request: string,
) {
  const history = yield* store.read(source)
  const intent = recordedRequest(history, request)

  if (!intent || isInvitation(intent)) {
    return yield* invalidRequest()
  }

  const outcome = recordedOutcome(history, request)
  const { target } = intent

  if (outcome) {
    return {
      content: outcomeText(target, outcome),
      guard: { coordination: { source, target: outcome.targetRun && target } },
    }
  }

  return undefined
})

const unattendedLimit = 32

const checkLimits = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  hasCapacity: boolean,
): Effect.Effect<void, ToolFailure> => {
  if (!hasCapacity) {
    return new ToolFailure({
      message:
        'Too many outstanding thread requests. End your turn and continue when an outcome arrives, or cancel a request.',
    })
  }

  return !startedByUser(history, runId) && unattendedRequests(history) >= unattendedLimit
    ? new ToolFailure({
        message: `This thread already sent ${unattendedLimit} requests since the last user message. Finish with what you have or report to the user.`,
      })
    : Effect.void
}

const makeSubmissions = (
  stored: ThreadLookup,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices,
  check: ThreadCreation['Service']['checkAgent'],
  { capacity, register }: RequestTracker,
  board: Effect.Success<ReturnType<typeof makeTeamBoard>> | undefined,
  admission: Semaphore.Semaphore,
) => {
  const admit = Effect.fnUntraced(
    function* (
      source: ThreadId,
      { event, project }: Effect.Success<ReturnType<typeof planRequest>>,
    ) {
      const history = yield* store.read(source)
      const prior = recordedRequest(history, event.request)

      if (prior) {
        return receipt(prior)
      }

      if (board && !('create' in event)) {
        yield* board.checkMemberStopped(event.target).pipe(Effect.mapError(planningFailure))
      }

      yield* checkLimits(history, event.runId, capacity(source, project))

      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const [saved] = yield* store.appendBatch(source, [event], undefined, {
            coordination: { source, target: 'create' in event ? undefined : event.target },
          })

          if (saved?._tag !== 'ThreadRequested') {
            return yield* unavailable()
          }

          register(trackRequest(source, project, saved, false))

          services.changes.publish(source, 'Durable')

          return receipt(saved)
        }),
      )
    },
    (effect) => admission.withPermit(effect),
  )

  const invite = Effect.fnUntraced(
    function* (identity: ToolCallIdentity, args: Schema.Json) {
      if (!board) {
        return yield* unavailable()
      }

      const { threadId: source } = identity
      const { project } = yield* policy.access(source)

      const {
        receipt: saved,
        intent,
        closed,
      } = yield* board
        .invitePeer(identity, args, capacity(source, project))
        .pipe(Effect.mapError(planningFailure))

      if (!closed) {
        register(trackRequest(source, project, intent, false))
      }

      services.changes.publish(source, 'Durable')

      return JSON.stringify({
        ...saved,
        request: saved.inputId,
        thread: intent.target,
        status: 'saved',
      })
    },
    (effect) => admission.withPermit(Effect.uninterruptible(effect)),
  )

  return Effect.fnUntraced(function* (identity: ToolCallIdentity, name: string, args: Schema.Json) {
    if (name === invitePeerName) {
      return yield* invite(identity, args)
    }

    const { threadId: source } = identity
    const prior = recordedRequest(yield* store.read(source), requestId(identity))

    if (prior) {
      return receipt(prior)
    }

    return yield* admit(source, yield* planRequest(stored, policy, identity, name, args, check))
  })
}

const submitted = new Set(['start_thread', 'message_thread', invitePeerName])

const commands = (
  stored: ThreadLookup,
  store: ThreadStore['Service'],
  policy: Policy,
  services: DeliveryServices & NoticeDelivery,
  check: ThreadCreation['Service']['checkAgent'],
  tracker: RequestTracker,
  operations: ReturnType<typeof makeCoordinationOperations>,
  rooms: Rooms['Service'],
  board: Effect.Success<ReturnType<typeof makeTeamBoard>> | undefined,
  admission: Semaphore.Semaphore,
) => {
  const { active, cancel } = tracker
  const submit = makeSubmissions(stored, store, policy, services, check, tracker, board, admission)
  const notify = makeNoticeSender(store, policy, services)

  const cancelRequest = Effect.fnUntraced(function* (source: ThreadId, args: Schema.Json) {
    const { request } = yield* Schema.decodeUnknownEffect(WaitThread)(args)
    const entry = active.get(request)

    if (!entry || entry.source !== source) {
      if (!recordedRequest(yield* store.read(source), request)) {
        return yield* invalidRequest()
      }

      return JSON.stringify({ request, status: 'unchanged' })
    }

    const status = yield* entry.gate.withPermit(cancel(entry))

    return JSON.stringify({ request, status })
  })

  return Effect.fnUntraced(
    function* (identity: ToolCallIdentity, name: string, args: Schema.Json) {
      const { threadId: source, runId } = identity

      if (!scopeAllows(coordinationScope(yield* store.read(source), runId), name)) {
        return yield* unavailable()
      }

      if (submitted.has(name)) {
        return yield* submit(identity, name, args)
      }

      switch (name) {
        case 'post_room':
        case 'room':
          return yield* rooms.agent(identity, name, args)
        case 'group_threads':
        case 'organize_thread':
          return yield* operations(source, name, args).pipe(Effect.ensuring(rooms.refresh))
        case sendNoticeName:
          return yield* notify(identity, args)
        case 'cancel_thread_request':
          return yield* cancelRequest(source, args)
        default:
          return yield* operations(source, name, args)
      }
    },
    Effect.mapError((error) => (error._tag === 'ToolFailure' ? error : unavailable())),
  )
}

export const makeThreadRequests = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
  stored: ThreadLookup = (id) => storedThread(database, id),
  teamPlanning: boolean = false,
) {
  const policy = makeCoordination(database)
  const changes = makeBoardChanges()
  let publishBoard: ThreadExecution['Service']['changes']['publishBoard'] | undefined

  const ready = yield* Deferred.make<{
    readonly handoff: (id: ThreadId, deliveryId: string | undefined) => void
    readonly execute: ThreadCoordination['Service']['execute']
    readonly planning: ReturnType<typeof boardPlanning> | undefined
    readonly startPeers: ReturnType<typeof peerProposals>
    readonly commandIds: ThreadExecution['Service']['commandIds']
  }>()

  const board = yield* makeTeamBoard(
    database,
    authority,
    (change) =>
      Effect.sync(() => {
        changes.recheck(change)

        publishBoard?.(change)
      }),
    (thread) => Effect.flatMap(Deferred.await(ready), ({ commandIds }) => commandIds(thread)),
  )

  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  const reader = Context.get(
    yield* Layer.build(threadDatabaseReader(database)),
    SqlClient.SqlClient,
  )

  const writer = Context.get(
    yield* Layer.build(threadDatabaseWriter(database)),
    SqlClient.SqlClient,
  )

  const service = ThreadCoordination.of({
    allowed: coordinationAccess(reader, teamPlanning),
    ...(teamPlanning && {
      confirmBoardWake: confirmBoardWake(reader, writer, changes.recheck),
      reviewBoard: (identity, decision, end) =>
        Effect.flatMap(Deferred.await(ready), ({ handoff }) =>
          board.review(identity, decision, end).pipe(
            Effect.mapError(planningFailure),
            Effect.map((deliveryId) => handoff(identity.threadId, deliveryId)),
          ),
        ),
      parkBoard: (identity, wait, end) =>
        board.parkBoard(identity, wait, end).pipe(Effect.mapError(planningFailure)),
      resumeBoard: (identity) =>
        board.resumeBoard(identity).pipe(
          Effect.retry({
            times: 3,
            schedule: Schedule.exponential('100 millis'),
            while: (error) => error.reason === 'Unavailable',
          }),
          Effect.catch((error) => {
            if (error.reason === 'Unavailable') {
              changes.recheck({ thread: identity.threadId })
            }

            return error.reason === 'NotFound' || error.reason === 'NotOwner'
              ? Effect.fail(planningFailure(error))
              : Effect.succeed(false)
          }),
        ),

      recoverAttempt: (identity, command) =>
        Effect.flatMap(Deferred.await(ready), ({ planning }) =>
          planning ? planning.recoverAttempt(identity, command) : Effect.fail(unavailable()),
        ),
      changeCriteria: (identity, command) =>
        Effect.flatMap(Deferred.await(ready), ({ planning }) =>
          planning ? planning.changeCriteria(identity, command) : Effect.fail(unavailable()),
        ),
      startPeers: (identity, command) =>
        Effect.flatMap(Deferred.await(ready), ({ startPeers }) => startPeers(identity, command)),
      canResumeInvitation: (thread, peer) =>
        invitationAccess(Layer.succeed(SqlClient.SqlClient, reader), () =>
          changes.recheck({ thread }),
        )(thread, peer),
      openTeam: (identity, opening) =>
        Effect.flatMap(Deferred.await(ready), ({ planning }) =>
          planning ? planning.openTeam(identity, opening) : Effect.fail(unavailable()),
        ),
    }),
    wait: (source, request) =>
      waitForRequest(store, source, request).pipe(
        Effect.catchTag('ThreadStoreError', () => Effect.fail(unavailable())),
      ),
    execute: (identity, name, args) =>
      Effect.flatMap(Deferred.await(ready), ({ execute, planning }) => {
        if (name === boardName || name === planBoardName || name === workBoardName) {
          return planning ? planning.execute(identity, name, args) : Effect.fail(unavailable())
        }

        return execute(identity, name, args)
      }),
  })

  const connect = Effect.fnUntraced(function* (
    layer: ReturnType<typeof Rooms.layer> = Rooms.layer(database, authority, teamPlanning),
  ) {
    const execution = yield* ThreadExecution

    const {
      placeAgent: place,
      fetchAgentBase: fetchBase,
      checkAgent,
      releaseAgent,
    } = yield* ThreadCreation

    const rooms = Context.get(yield* Layer.build(layer), Rooms)

    publishBoard = execution.changes.publishBoard

    const services = {
      ...execution,
      place,
      fetchBase,
      releaseAgent,
      ...(teamPlanning && { invitationReader: reader }),
    }

    const operations = makeCoordinationOperations(
      database,
      authority,
      yield* ThreadOrganization,
      yield* ThreadArchive,
      execution.changes,
    )

    const tracker = yield* makeRequestTracker(database, store, policy, services)
    const planning = teamPlanning ? boardPlanning(board, rooms) : undefined

    const admission = yield* Semaphore.make(1)

    const deliver = teamPlanning ? yield* makeBoardReports(database, execution) : undefined

    yield* Deferred.succeed(ready, {
      commandIds: execution.commandIds,
      handoff: (id, deliveryId) => {
        if (deliver && deliveryId) {
          execution.changes.deliverBeforeRelease(
            id,
            deliver(deliveryId, id).pipe(
              Effect.catch(() => Effect.sync(() => changes.recheck({ thread: id }))),
            ),
          )
        }
      },
      startPeers: peerProposals(board, stored, checkAgent, tracker, admission, services.changes),
      execute: commands(
        stored,
        store,
        policy,
        services,
        checkAgent,
        tracker,
        operations,
        rooms,
        teamPlanning ? board : undefined,
        admission,
      ),
      planning,
    })

    yield* startBoardWakes(reader, writer, execution, changes, teamPlanning, store, deliver)

    if (!deliver) {
      return { rooms, teamStop: TeamStop.off }
    }

    const { stop } = yield* makeTeamStop(writer, execution)
    const end = yield* makeTeamEnding(database, writer, execution, stop, deliver, rooms.refresh)

    return { rooms, teamStop: TeamStop.of({ stop, end }) }
  })

  return { service, connect, board }
})
