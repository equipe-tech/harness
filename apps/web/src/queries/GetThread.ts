import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { Query } from 'effect/ui'

import {
  watchThread,
  WorkspaceClient,
  workspaceFailure,
} from '../workspace/services/WorkspaceClient.ts'

export class GetThread extends Query.StreamService<GetThread>()('workspace/GetThread', {
  args: { id: ThreadId, preview: Schema.Boolean },
  success: ThreadDetail,
  error: WorkspaceError,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ id, preview }) =>
        preview
          ? Stream.fromEffect(client.GetThread({ id }).pipe(Effect.mapError(workspaceFailure)))
          : watchThread(id).pipe(
              Stream.mapAccumEffect(
                () => 0,
                (acknowledged, thread) => {
                  const { sequence } = thread

                  if (sequence <= acknowledged) {
                    return Effect.succeed([acknowledged, [thread]])
                  }

                  return client.MarkThreadRead({ id, sequence }).pipe(
                    Effect.match({
                      onFailure: () => [acknowledged, [thread]],
                      onSuccess: () => [sequence, [thread]],
                    }),
                  )
                },
              ),
            )
    }),
  )
}
