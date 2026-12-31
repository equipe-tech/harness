import { ThreadStore } from '@harness/agent-loop/thread-store'
import { catalogFileOperations } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { parentThreads, summarizeInheritance } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread, workToolServices } from '@harness/thread-runtime/thread-runtime'
import { makeWorkTools } from '@harness/tools/work-tools'
import { Effect } from 'effect'
import type { Context, Layer } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

type WorkToolServices = Context.Context<Layer.Success<ReturnType<typeof workToolServices>>>

export const makeInheritanceSummaries = Effect.fnUntraced(function* (
  database: string,
  tools: WorkToolServices,
) {
  const parents = yield* parentThreads(database)

  return (id: ThreadId, thread: Pick<SavedThread, 'inherited'>) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const registry = yield* makeWorkTools()
      const names = new Set(registry.definitions.map(({ name }) => name))
      const fileOperations = catalogFileOperations(names)(registry)

      return yield* summarizeInheritance(store, parents, fileOperations, id, thread)
    }).pipe(
      Effect.provideContext(tools),
      Effect.provide(ThreadStore.sqlite(database)),
      Effect.scoped,
      Effect.mapError(unavailable),
    )
})
