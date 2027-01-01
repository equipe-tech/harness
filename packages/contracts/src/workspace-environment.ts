import { Effect, Schema } from 'effect'
import { Mac } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { Rpc, RpcMiddleware } from 'effect/rpc'

import { EnvironmentId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

export const environmentHeader = 'x-harness-environment'
export const pairingCapabilityHeader = 'x-harness-pairing-capability'
export const legacyWorkspaceScopeHeader = 'x-harness-legacy-workspace-scope'
export const environmentPath = '/environment'
export const challengeHeader = 'x-harness-challenge'

export const WorkspaceEnvironment = Schema.Struct({
  id: EnvironmentId,
  protocol: Schema.Literal(1),
  capabilities: Schema.Struct({
    commands: Schema.Literal(true),
    uploads: Schema.Literal(true),
    live: Schema.Literal(true),
  }),
})

export const workspaceEnvironment = (id: EnvironmentId): typeof WorkspaceEnvironment.Type => ({
  id,
  protocol: 1,
  capabilities: { commands: true, uploads: true, live: true },
})

export const LocalSessionToken = Schema.String.check(Schema.isPattern(/^\d{13}\.v1\.[\w-]{43}$/u))

export const NodeSessionToken = Schema.String.check(
  Schema.isPattern(/^\d{13}\.node-v1\.[\w-]{43}$/u),
)

export const isNodeSessionToken = Schema.is(NodeSessionToken)
export const nodeProjectsCapability = 'node-projects'

export const EnvironmentChallenge = Schema.fromJsonString(
  Schema.Struct({
    nonce: Schema.String.check(Schema.isUUID(4)),
    expires: Schema.String.check(Schema.isPattern(/^\d{13}$/u)),
    capability: Schema.optionalKey(Schema.Literal(nodeProjectsCapability)),
  }),
)

export class WorkspaceAccess extends RpcMiddleware.Service<WorkspaceAccess>()('WorkspaceAccess', {
  error: WorkspaceError,
}) {}

export const ProveEnvironment = Rpc.make('ProveEnvironment', {
  payload: { challenge: Schema.NonEmptyString.check(Schema.isMaxLength(128)) },
  success: Schema.String,
  error: WorkspaceError,
})

const encoder = new TextEncoder()

export const environmentProof = Effect.fnUntraced(function* (
  session: string,
  id: EnvironmentId,
  nonce: string,
) {
  const mac = yield* Mac.Mac
  const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(session))
  const capability = isNodeSessionToken(session) ? `.${nodeProjectsCapability}` : ''

  const message = encoder.encode(
    `harness.workspace.1.commands.uploads.live${capability}.${id}.${nonce}`,
  )

  return Base64Url.encode(yield* mac.sign(key, message))
})
