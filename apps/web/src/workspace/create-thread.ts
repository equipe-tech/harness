import { ThreadId } from '@harness/contracts/ids'
import {
  CreateThread as CreateThreadRequest,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect, Fiber, Schema } from 'effect'
import { Command } from 'effect/ui'

import { rejectsReference } from './mention-support.ts'
import { ProjectsTag } from './projects-tag.ts'
import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'

export class CreateThread extends Command.Service<CreateThread>()('workspace/CreateThread', {
  args: {
    ...CreateThreadRequest.fields,
    recover: Schema.optionalKey(Schema.Boolean),
    retrySetup: Schema.optionalKey(Schema.Boolean),
  },
  success: ThreadId,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag],
}) {
  static retrySetup(request: CreateThreadRequest) {
    return this.make(request.remoteProject ? { ...request, retrySetup: true } : request)
  }

  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const scope = yield* Effect.scope

      return ({ group, recover, retrySetup, ...input }) => {
        const request = { ...input, background: true } as const

        const create = requireServerSupport(
          group === undefined
            ? client.CreateThread(request)
            : client.CreateThreadInGroup({ ...request, group }),
          (defect) => rejectsReference(defect, input.mentions),
        )

        const reserved = requireServerSupport(
          client.GetRemoteThreadStart({ ...request, ...(group && { group }) }),
        )

        const attempt =
          !input.remoteProject || retrySetup
            ? create
            : recover
              ? reserved.pipe(
                  Effect.catch((error) =>
                    error.reason === 'NotFound' ? create : Effect.fail(error),
                  ),
                )
              : create.pipe(
                  Effect.catch((error) =>
                    error.reason === 'Unavailable'
                      ? reserved.pipe(Effect.mapError(() => error))
                      : Effect.fail(error),
                  ),
                )

        return attempt.pipe(
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.flatMap(Fiber.join),
        )
      }
    }),
  )
}
