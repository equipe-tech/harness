import type { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type {
  BoardAudience,
  BoardExpansion,
  BoardStart,
  ObjectiveId,
} from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import type { Semaphore } from 'effect'
import { Effect, Option } from 'effect'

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

export const peerProposals = (
  board: Board,
  stored: ThreadLookup,
  check: Check,
  tracker: RequestTracker,
  admission: Semaphore.Semaphore,
  changes: ThreadChanges,
): NonNullable<ThreadCoordination['Service']['startPeers']> =>
  Effect.fnUntraced(
    function* (identity, command) {
      const { threadId: source } = identity
      const current = yield* stored(source)

      if (Option.isNone(current)) {
        return yield* unavailable()
      }

      const project = current.value.project ?? current.value.cwd

      const resolve = (prepared?: BoardExpansion) =>
        admission.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const result = yield* board
                .startPeers(
                  identity,
                  command,
                  tracker.capacity(source, project, command.peers.length),
                  prepared,
                )
                .pipe(
                  Effect.mapError((error) =>
                    prepared && error.reason === 'Limit'
                      ? new ToolFailure({
                          message:
                            'The team or proposal limit was reached. Try shorter instructions or fewer peers.',
                        })
                      : planningFailure(error),
                  ),
                )

              if (result._tag !== 'Saved') {
                return result
              }

              const peers = result.dispatches.map(({ intent, closed }) => {
                if (!closed) {
                  tracker.register(trackRequest(source, project, intent, false))
                }

                return { thread: intent.target, request: intent.request, status: 'saved' }
              })

              changes.publish(source, 'Durable')

              changes.publishBoard({ objective: result.receipt.objective })

              return {
                _tag: 'Saved' as const,
                content: JSON.stringify({ ...result.receipt, peers }),
              }
            }),
          ),
        )

      const result = yield* resolve()

      if (result._tag !== 'Prepare') {
        return result
      }

      const prepared = yield* prepare(current.value, check, source, command, result)
      const answer = yield* resolve(prepared)

      return answer._tag === 'Prepare' ? yield* unavailable() : answer
    },
    Effect.mapError((error) => (error._tag === 'ToolFailure' ? error : unavailable())),
  )
