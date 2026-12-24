import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Effect, Layer } from 'effect'

export class CoordinationStore extends Context.Service<
  CoordinationStore,
  Pick<ReturnType<typeof makeCoordination>, 'get' | 'set' | 'group'>
>()('@harness/server/CoordinationStore') {
  static readonly sqlite = (database: string) =>
    Layer.succeed(CoordinationStore, makeCoordination(database))

  static readonly readOnly = Layer.succeed(CoordinationStore, {
    get: (project) =>
      Effect.succeed({
        project,
        enabled: false,
        results: false,
        manage: false,
        recipients: [],
        starts: [],
        groups: [],
      }),
    set: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    group: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}
