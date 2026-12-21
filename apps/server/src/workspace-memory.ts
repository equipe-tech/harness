import { MemoryError, privateMemory } from '@harness/contracts/memory'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'

export class WorkspaceMemory extends Context.Service<
  WorkspaceMemory,
  ThreadCatalog['Service']['memory']
>()('@harness/server/WorkspaceMemory') {
  static readonly readOnly = Layer.succeed(WorkspaceMemory, {
    read: (project) =>
      Effect.succeed({ project, version: 'preview', policy: privateMemory, entries: [] }),
    update: () => Effect.fail(new MemoryError({ reason: 'Unavailable' })),
    evidence: () => Effect.succeed({ events: [] }),
  })
}
