import { ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { RoomQuestion } from '../workspace/room-panel.ts'
import { requireServerSupport, WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export class GetMemberQuestion extends Query.Service<GetMemberQuestion>()(
  'workspace/GetMemberQuestion',
  {
    args: RoomQuestion.fields,
    success: Schema.requiredKey(ThreadDetail.fields.pendingQuestion),
    error: WorkspaceError,
    staleTime: '1 minute',
    idleTimeToLive: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ thread, sequence }) =>
          requireServerSupport(client.GetThreadSession({ id: thread })).pipe(
            Effect.flatMap((session) =>
              session.id === thread &&
              session.alert?.kind === 'Waiting' &&
              session.alert.sequence === sequence &&
              session.pendingQuestion
                ? Effect.succeed(session.pendingQuestion)
                : Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
            ),
          ),
    ),
  )
}
