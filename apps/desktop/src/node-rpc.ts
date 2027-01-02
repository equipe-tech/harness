import { DesktopWatch } from '@harness/contracts/desktop-nodes'
import type { DesktopCommand } from '@harness/contracts/desktop-nodes'
import { sideChatsHeader } from '@harness/contracts/side-chat'
import {
  CreateThread,
  WorkspaceError,
  WorkspaceLiveRpc,
  WorkspaceRpc,
  workspaceRpcPath,
  workspaceSyncHeader,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { WorkspaceCursor, workspaceResumeHeader } from '@harness/contracts/workspace-sync'
import { Effect, Option, Schema, Stream } from 'effect'
import { Headers, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient } from 'effect/rpc'
import type { RpcClientError, RpcGroup } from 'effect/rpc'

import {
  threadReadHeaders,
  threadWatchHeaders,
} from '../../web/src/workspace/services/thread-headers.ts'
import {
  WorkspaceLive,
  workspaceFailure,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import type { OpenWatch } from '../../web/src/workspace/services/WorkspaceClient.ts'

const start = new Set(['CreateThread', 'CreateThreadInGroup', 'GetRemoteThreadStart'])
const strict = { onExcessProperty: 'error' } as const
const refused = () => new WorkspaceError({ reason: 'ReadOnly' })
const invalid = () => new WorkspaceError({ reason: 'InvalidInput' })

const strictStart = Schema.is(
  CreateThread.check(
    Schema.makeFilter(
      ({ background, remoteProject, checkout }) =>
        background === true &&
        remoteProject !== undefined &&
        checkout._tag === 'NewWorktree' &&
        checkout.fromRemote === true &&
        checkout.base === 'next' &&
        checkout.source?.remote === 'origin' &&
        checkout.source.branch === 'next',
    ),
  ),
)

const command = Effect.fnUntraced(function* ({ tag, payload, id }: typeof DesktopCommand.Type) {
  const rpc = WorkspaceRpc.requests.get(tag)

  if (!rpc) {
    return yield* refused()
  }

  if (start.has(tag) && !strictStart(payload)) {
    return yield* invalid()
  }

  const schema = Schema.toCodecJson(rpc.payloadSchema)

  yield* Schema.decodeUnknownEffect(schema)(payload, strict).pipe(Effect.mapError(invalid))

  const headers = tag === 'GetThread' ? Object.entries(threadReadHeaders) : []
  const url = tag === 'UploadAttachment' ? workspaceUploadPath : workspaceRpcPath

  return HttpClientRequest.post(url).pipe(
    HttpClientRequest.bodyJsonUnsafe({ _tag: 'Request', tag, id, payload, headers }),
  )
})

export const nodeCommand = Effect.fnUntraced(function* (request: typeof DesktopCommand.Type) {
  const post = yield* command(request)
  const client = yield* HttpClient.HttpClient

  return yield* client.execute(post).pipe(
    Effect.flatMap((response) => response.text),
    Effect.mapError(workspaceFailure),
  )
})

type Live = RpcGroup.Rpcs<typeof WorkspaceLiveRpc>

type Watch = Extract<Live, { readonly _tag: (typeof DesktopWatch.Type)['tag'] }>

const supported = Schema.is(DesktopWatch.fields.tag)

const watchOperations = Array.from(WorkspaceLiveRpc.requests.values()).filter((rpc): rpc is Watch =>
  supported(rpc._tag),
)

const resumeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(WorkspaceCursor), strict)

const watchHeaders = ({ tag, resume }: typeof DesktopWatch.Type) => {
  if (tag !== 'WatchWorkspace') {
    return tag === 'WatchThread' ? threadWatchHeaders : {}
  }

  return {
    [workspaceSyncHeader]: '1',
    [sideChatsHeader]: '1',
    ...(resume &&
      (resume === 'reset' || Option.isSome(resumeCursor(resume))) && {
        [workspaceResumeHeader]: resume,
      }),
  }
}

export const nodeWatch = (request: typeof DesktopWatch.Type, openThread: OpenWatch) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const rpc = watchOperations.find(({ _tag }) => _tag === request.tag)

      if (!rpc) {
        return yield* refused()
      }

      const payload = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema))(
        request.payload,
        strict,
      ).pipe(Effect.mapError(invalid))

      const live = yield* WorkspaceLive
      const open = request.tag === 'WatchThread' ? openThread : live.open

      return open((_, authorization) =>
        Stream.unwrap(
          Effect.map(RpcClient.make(WorkspaceLiveRpc, { flatten: true }), (call) => {
            const headers = Headers.setAll(Headers.fromInput(authorization), watchHeaders(request))

            const result: Stream.Stream<unknown, WorkspaceError | RpcClientError.RpcClientError> =
              call(rpc._tag, payload, { headers, streamBufferSize: 0 })

            return result
          }),
        ),
      )
    }),
  )
