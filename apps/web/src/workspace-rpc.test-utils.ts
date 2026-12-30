import { WatchBackgroundLog } from '@harness/contracts/background-command'
import type { CommandLog, CommandSummary } from '@harness/contracts/background-command'
import { ThreadId } from '@harness/contracts/ids'
import { DecisionScope } from '@harness/contracts/project-decisions'
import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import type { ThreadBoard } from '@harness/contracts/thread-board'
import { WorkspaceAccess, WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type {
  ThreadDetail,
  ThreadFrame,
  ThreadPart,
  Workspace,
} from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Scheduler, Schema, Stream } from 'effect'
import type { Queue } from 'effect'
import type { HttpClientError } from 'effect/http'
import { HttpClient, HttpClientResponse, HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { Rpc, RpcMessage } from 'effect/rpc'
import { RpcClient, RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc'

import type { PullRequestWatch } from './workspace/services/PullRequestWatch.ts'

const watchedThread = Schema.decodeUnknownSync(
  Schema.Struct({ id: ThreadId, watchDiff: Schema.optionalKey(Schema.Boolean) }),
)

const watchedLog = Schema.decodeUnknownSync(WatchBackgroundLog.payloadSchema)
const watchedDecisions = Schema.decodeUnknownSync(DecisionScope)

type BackgroundStreams = {
  readonly commands: (id: ThreadId) => Stream.Stream<ReadonlyArray<CommandSummary>>
  readonly log: (id: ThreadId, commandId: number) => Stream.Stream<CommandLog>
}

export const live = <A>(value: A) => Stream.succeed(value).pipe(Stream.concat(Stream.never))

export const unavailable = () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))

export const interruptibleWatch = <A>(queue: Queue.Dequeue<A | null>) =>
  Stream.fromQueue(queue).pipe(
    Stream.mapEffect((value) =>
      value === null
        ? Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
        : Effect.succeed(value),
    ),
  )

export const requestProtocol = (
  answer: (
    request: RpcMessage.RequestEncoded,
    write: (frame: RpcMessage.FromServerEncoded) => Effect.Effect<void>,
  ) => Effect.Effect<void>,
) =>
  Layer.effect(
    RpcClient.Protocol,
    RpcClient.Protocol.make((write) =>
      Effect.succeed({
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: (clientId, request) =>
          request._tag === 'Request'
            ? answer(request, (frame) => write(clientId, frame))
            : Effect.void,
      }),
    ),
  )

export const workspaceProtocol = (
  workspace: Stream.Stream<Workspace, WorkspaceError>,
  thread: (id: ThreadId) => Stream.Stream<ThreadDetail | ThreadFrame | ThreadPart, WorkspaceError>,
  background: BackgroundStreams = { commands: () => Stream.succeed([]), log: () => Stream.empty },
  pulls: Pick<PullRequestWatch['Service'], 'badges' | 'environment'> = {
    badges: Stream.empty,
    environment: () => Stream.empty,
  },
  decisions: (scope: DecisionScope) => Stream.Stream<ProjectDecisions, WorkspaceError> = () =>
    Stream.never,
  board: (id: ThreadId) => Stream.Stream<ThreadBoard, WorkspaceError> = () => Stream.never,
) =>
  requestProtocol((request, write) => {
    const send = <A>(frames: Stream.Stream<A, WorkspaceError>) =>
      Stream.runForEach(frames, (frame) =>
        write({ _tag: 'Chunk', requestId: request.id, values: [frame] }),
      ).pipe(
        Effect.catch((error) =>
          write({
            _tag: 'Exit',
            requestId: request.id,
            exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error }] },
          }),
        ),
      )

    switch (request.tag) {
      case 'WatchWorkspace':
        return send(workspace)
      case 'WatchProjectDecisions':
        return send(decisions(watchedDecisions(request.payload)))
      case 'WatchThreadBoard':
        return send(board(watchedThread(request.payload).id))
      case 'WatchThread':
        return send(
          thread(watchedThread(request.payload).id).pipe(
            Stream.map((frame): ThreadFrame | ThreadPart =>
              '_tag' in frame ? frame : { _tag: 'Detail', thread: frame },
            ),
          ),
        )
      case 'WatchPullRequestStatuses':
        return send(pulls.badges)
      case 'WatchThreadEnvironment': {
        const { id, watchDiff } = watchedThread(request.payload)

        return send(pulls.environment(id, watchDiff))
      }
      case 'WatchBackgroundCommands':
        return send(background.commands(watchedThread(request.payload).id))
      case 'WatchBackgroundLog': {
        const { id, commandId } = watchedLog(request.payload)

        return send(background.log(id, commandId))
      }
      default:
        return Effect.void
    }
  })

export const workspaceHttp = <R extends Rpc.Any>(
  group: RpcGroup.RpcGroup<R>,
  beforeRequest: Effect.Effect<void> = Effect.void,
) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(RpcServer.toHttpEffect(group), (serve) =>
      HttpClient.makeWith<
        HttpClientError.HttpClientError,
        never,
        HttpClientError.HttpClientError,
        never
      >(
        Effect.flatMap((request) =>
          Effect.andThen(beforeRequest, serve).pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromClientRequest(request),
            ),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
            ),
            Effect.scoped,
            Effect.provideService(Scheduler.PreventSchedulerYield, true),
          ),
        ),
        Effect.succeed,
      ),
    ),
  ).pipe(
    Layer.provide([Layer.succeed(WorkspaceAccess, (next) => next), RpcSerialization.layerJson]),
  )

const allRequests = Array.from(WorkspaceRpc.requests.values())

type WorkspaceRequest = (typeof allRequests)[number]

export const workspaceRequests = <const Tag extends WorkspaceRequest['_tag']>(
  ...tags: ReadonlyArray<Tag>
) => {
  const named = new Set<string>(tags)

  return RpcGroup.make(
    ...allRequests.filter((rpc): rpc is Extract<WorkspaceRequest, { readonly _tag: Tag }> =>
      named.has(rpc._tag),
    ),
  )
}
