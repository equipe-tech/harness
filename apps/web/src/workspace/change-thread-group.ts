import { GroupThreads, ProjectGroups } from '@harness/contracts/coordination'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { Command } from 'effect/ui'

import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'
import { ThreadWriteOrder } from './thread-write-order.ts'

export class ChangeThreadGroup extends Command.Service<ChangeThreadGroup>()(
  'workspace/ChangeThreadGroup',
  { args: { request: GroupThreads }, success: ProjectGroups, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      const inOrder = yield* ThreadWriteOrder

      return ({ request }) =>
        client.EditThreadGroup(request).pipe(
          Effect.catchTag('RoomError', () =>
            Effect.fail(new WorkspaceError({ reason: 'InvalidSettings' })),
          ),
          requireServerSupport,
          inOrder(request.threads ?? []),
        )
    }),
  ).pipe(Layer.provide(ThreadWriteOrder.layer))
}
