import { MemoryError, MemoryScope, MemoryView } from '@harness/contracts/memory'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

export const memoryFailure = (error: unknown) =>
  error instanceof MemoryError ? error : new MemoryError({ reason: 'Unavailable' })

export class GetMemory extends Query.Service<GetMemory>()('settings/GetMemory', {
  args: { project: MemoryScope },
  success: MemoryView,
  error: MemoryError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (args) => client.GetMemory(args).pipe(Effect.mapError(memoryFailure))
    }),
  )
}
