import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Effect, Layer } from 'effect'

export class ThreadGroupStore extends Context.Service<
  ThreadGroupStore,
  Pick<ReturnType<typeof makeCoordination>, 'group' | 'place'>
>()('@harness/server/ThreadGroupStore') {
  static readonly sqlite = (database: string) =>
    Layer.succeed(ThreadGroupStore, makeCoordination(database))

  static readonly readOnly = Layer.succeed(ThreadGroupStore, {
    group: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    place: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}
