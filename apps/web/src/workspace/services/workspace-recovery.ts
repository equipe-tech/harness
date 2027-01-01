import { workspaceDurationLimitMs, WorkspaceRecovery } from '@harness/contracts/server-trace'
import { WorkspaceRpc, workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { confirmWorkspaceFrame } from '@harness/contracts/workspace-sync'
import type { WireWorkspace } from '@harness/contracts/workspace-sync'
import { Clock, Context, Duration, Effect, Layer, Schema } from 'effect'
import type { Redacted } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

const isCause = Schema.is(WorkspaceRecovery.fields.cause)

export const disconnectCause = (tag: string) => (isCause(tag) ? tag : 'Other')

const boundedMs = (ms: number) => Math.min(workspaceDurationLimitMs, Math.round(ms))

export const WorkspaceVerifier = Context.Reference<typeof confirmWorkspaceFrame>(
  'web/WorkspaceVerifier',
  { defaultValue: () => confirmWorkspaceFrame },
)

export const ReportRecovery = Context.Reference<(report: WorkspaceRecovery) => Effect.Effect<void>>(
  'web/ReportRecovery',
  { defaultValue: () => () => Effect.void },
)

export type WorkspaceOutage = {
  readonly cause: WorkspaceRecovery['cause']
  readonly start: bigint
  readonly connectedMs: number | undefined
  readonly hadLiveWorkspace: boolean
}

export const workspaceRecovered = Effect.fnUntraced(function* (
  { start, cause, connectedMs, hadLiveWorkspace }: WorkspaceOutage,
  snapshot: WireWorkspace,
) {
  const durationMs = Duration.toMillis((yield* Clock.monotonicTimeNanos) - start)

  yield* Effect.logInfo({ event: 'workspace.recovered', cause, durationMs }).pipe(
    Effect.annotateLogs({ recoveryRows: snapshot.threads.length }),
  )

  if (hadLiveWorkspace && !snapshot.preview) {
    const report = yield* ReportRecovery

    yield* report({
      cause,
      outcome: snapshot.sync?._tag ?? 'Snapshot',
      recoveryMs: boundedMs(durationMs),
      ...(connectedMs !== undefined && { connectedMs: boundedMs(connectedMs) }),
    })
  }
})

export const workspaceRecoveryReports = (token: Redacted.Redacted<string> | undefined) => {
  if (token === undefined) {
    return Layer.empty
  }

  const protocol = RpcClient.layerProtocolHttp({
    url: workspaceRpcPath,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
  }).pipe(Layer.provide(RpcSerialization.layerJson))

  return Layer.effect(
    ReportRecovery,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const http = yield* HttpClient.HttpClient

      return (report: WorkspaceRecovery) =>
        Effect.gen(function* () {
          const client = yield* RpcClient.make(WorkspaceRpc, { disableTracing: true })

          yield* client.ReportWorkspaceRecovery(report)
        }).pipe(
          Effect.scoped,
          Effect.provide(protocol),
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: 'error',
            referrerPolicy: 'origin',
            credentials: 'omit',
          }),
          Effect.withTracerEnabled(false),
          Effect.timeout('2 seconds'),
          Effect.ignoreCause,
          Effect.forkIn(scope),
          Effect.asVoid,
        )
    }),
  )
}
