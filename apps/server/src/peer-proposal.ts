import type { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type {
  BoardAudience,
  BoardExpansion,
  BoardInvite,
  BoardReceipt,
  BoardStart,
  ObjectiveId,
} from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import type { Semaphore } from 'effect'
import { Effect, Option } from 'effect'

import type { savedDispatch } from './board-dispatch.ts'
import { planningFailure } from './board-planning.ts'
import { jsonDigest } from './json-digest.ts'
import { isRemoteWorktree, peerRepository } from './peer-repository.ts'
import { trackRequest } from './request-delivery.ts'
import { threadStart } from './request-intent.ts'
import type { RequestTracker } from './request-reconciliation.ts'
import type { makeTeamBoard } from './team-board.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadCreation } from './thread-creation.ts'
import type { ThreadLookup } from './thread-lookup.ts'

type Board = Effect.Success<ReturnType<typeof makeTeamBoard>>

type Check = ThreadCreation['Service']['checkAgent']

type Prepare = { readonly audience: BoardAudience; readonly objective: ObjectiveId }

const unavailable = () => new ToolFailure({ message: 'Could not start peers for this Board.' })

const prepare = Effect.fnUntraced(function* (
  thread: SavedThread,
  check: Check,
  source: ThreadId,
  command: BoardStart,
  { audience, objective }: Prepare,
) {
  const placements = yield* Effect.forEach(
    command.peers,
    Effect.fnUntraced(function* (peer) {
      const target = ThreadId.make(crypto.randomUUID())
      const inputId = InputId.make('invitation:' + jsonDigest([objective, target]))

      const create = yield* threadStart(
        thread,
        audience.project,
        inputId,
        { ...peer, group: audience.group },
        check,
        source,
      )

      const { project, checkout } = create
      const placement = { target, title: peer.title, create }

      if (isRemoteWorktree(checkout)) {
        const { repository } = yield* peerRepository(project, checkout)

        return { ...placement, repository }
      }

      return placement
    }),
  )

  return { command, placements } satisfies BoardExpansion
})

type SavedRequests = {
  readonly receipt: BoardReceipt
  readonly dispatches: ReadonlyArray<Effect.Success<ReturnType<typeof savedDispatch>>>
}

export const peerRequests = (
  board: Board,
  stored: ThreadLookup,
  check: Check,
  tracker: RequestTracker,
  admission: Semaphore.Semaphore,
  changes: ThreadChanges,
): Required<Pick<ThreadCoordination['Service'], 'startPeers' | 'invitePeers'>> => {
  const sender = Effect.fnUntraced(function* (source: ThreadId) {
    const current = yield* stored(source)

    return Option.isSome(current)
      ? { thread: current.value, project: current.value.project ?? current.value.cwd }
      : yield* unavailable()
  })

  const track = (source: ThreadId, project: string, { receipt, dispatches }: SavedRequests) => {
    const peers = dispatches.map(({ intent, closed }) => {
      if (!closed) {
        tracker.register(trackRequest(source, project, intent, false))
      }

      return { thread: intent.target, request: intent.request, status: 'saved' }
    })

    changes.publish(source, 'Durable')

    changes.publishBoard({ objective: receipt.objective })

    return { _tag: 'Saved' as const, content: JSON.stringify({ ...receipt, peers }) }
  }

  const invitePeers = Effect.fnUntraced(
    function* (identity: ToolCallIdentity, command: BoardInvite) {
      const { threadId: source } = identity
      const { project } = yield* sender(source)
      const capacity = tracker.capacity(source, project, command.members.length)

      const result = yield* board
        .invite(identity, command, capacity)
        .pipe(Effect.mapError(planningFailure))

      return result._tag === 'Saved' ? track(source, project, result) : result
    },
    (effect) => admission.withPermit(Effect.uninterruptible(effect)),
    Effect.mapError((error) => (error._tag === 'ToolFailure' ? error : unavailable())),
  )

  const startPeers = Effect.fnUntraced(
    function* (identity: ToolCallIdentity, command: BoardStart) {
      const { threadId: source } = identity
      const { thread, project } = yield* sender(source)

      const resolve = (prepared?: BoardExpansion) =>
        Effect.gen(function* () {
          const capacity = tracker.capacity(source, project, command.peers.length)

          const result = yield* board.startPeers(identity, command, capacity, prepared).pipe(
            Effect.mapError((error) =>
              prepared && error.reason === 'Limit'
                ? new ToolFailure({
                    message:
                      'The team or proposal limit was reached. Try shorter instructions or fewer peers.',
                  })
                : planningFailure(error),
            ),
          )

          return result._tag === 'Saved' ? track(source, project, result) : result
        }).pipe(Effect.uninterruptible, (effect) => admission.withPermit(effect))

      const result = yield* resolve()

      if (result._tag !== 'Prepare') {
        return result
      }

      const prepared = yield* prepare(thread, check, source, command, result)
      const answer = yield* resolve(prepared)

      return answer._tag === 'Prepare' ? yield* unavailable() : answer
    },
    Effect.mapError((error) => (error._tag === 'ToolFailure' ? error : unavailable())),
  )

  return { startPeers, invitePeers }
}
