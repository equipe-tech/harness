import { MemoryError, MemoryEvidence, SourceQuery } from '@harness/contracts/memory'
import { Effect } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { memoryFailure } from './GetMemory.ts'

export class GetMemoryEvidence extends Query.Service<GetMemoryEvidence>()(
  'settings/GetMemoryEvidence',
  {
    args: SourceQuery.fields,
    success: MemoryEvidence,
    error: MemoryError,
    staleTime: 0,
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (args) => client.GetMemoryEvidence(args).pipe(Effect.mapError(memoryFailure))
    }),
  )
}
