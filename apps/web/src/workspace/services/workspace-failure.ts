import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Predicate, Schema } from 'effect'
import { RpcClientError } from 'effect/rpc'

const rpcError = Schema.is(RpcClientError.RpcClientError)

export const workspaceFailure = (error: { readonly _tag: string }) => {
  if (
    rpcError(error) &&
    Predicate.hasProperty(error.cause, 'cause') &&
    error.cause.cause instanceof WorkspaceError
  ) {
    return error.cause.cause
  }

  return error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'Unavailable' })
}
