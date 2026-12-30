import { GroupThreads, ProjectGroups } from '@harness/contracts/coordination'
import { RoomFailure } from '@harness/contracts/room'
import { Effect, Layer } from 'effect'
import { Command } from 'effect/ui'

import { requireRoomSupport } from './room-commands.ts'
import { WorkspaceClient } from './services/WorkspaceClient.ts'
import { ThreadWriteOrder } from './thread-write-order.ts'

export class ChangeThreadGroup extends Command.Service<ChangeThreadGroup>()(
  'workspace/ChangeThreadGroup',
  { args: { request: GroupThreads }, success: ProjectGroups, error: RoomFailure },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      const inOrder = yield* ThreadWriteOrder

      return ({ request }) =>
        client.EditThreadGroup(request).pipe(requireRoomSupport, inOrder(request.threads ?? []))
    }),
  ).pipe(Layer.provide(ThreadWriteOrder.layer))
}
