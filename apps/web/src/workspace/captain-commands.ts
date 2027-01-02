import {
  AppointCaptain as AppointCaptainRequest,
  CaptainWork,
  CaptainWorkTarget,
} from '@harness/contracts/captain'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Fiber, Schema } from 'effect'
import { Command } from 'effect/ui'

import { GetCaptainWork } from '../queries/GetCaptainWork.ts'
import { rejectsReference } from './mention-support.ts'
import { ProjectsTag } from './projects-tag.ts'
import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'

export class AppointCaptain extends Command.Service<AppointCaptain>()('workspace/AppointCaptain', {
  args: AppointCaptainRequest.fields,
  success: ThreadId,
  error: WorkspaceError,
  invalidates: () => [ProjectsTag, GetCaptainWork],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const scope = yield* Effect.scope

      return (request) =>
        requireServerSupport(client.AppointCaptain(request), (defect) =>
          rejectsReference(defect, request.mentions),
        ).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.flatMap(Fiber.join))
    }),
  )
}

export class EndCaptainWork extends Command.Service<EndCaptainWork>()('workspace/EndCaptainWork', {
  args: { ...GetCaptainWork.args.fields, work: CaptainWorkTarget },
  success: Schema.Array(CaptainWork),
  error: WorkspaceError,
  mode: 'queue',
  group: ['id'],
  invalidates: () => [GetCaptainWork],
  writes: (work, { id }) => [GetCaptainWork.set({ id }, work)],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ id, work }) =>
          requireServerSupport(client.EndCaptainWork({ id, work })),
    ),
  )
}
