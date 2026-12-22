import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { readThreadMemory } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { contextMeter, memoryCharacters, meteredModel } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

export const savedContextMeter = (sql: SqlClient.SqlClient, sources: MeterSources) => ({
  read: (
    id: ThreadId,
    row: Parameters<typeof contextMeter>[0],
    history: ReadonlyArray<ThreadEvent>,
  ) =>
    meteredModel(row, history, sources)
      ? Effect.map(readThreadMemory(sql, id), (memory) =>
          contextMeter(row, history, sources, memory),
        )
      : Effect.succeed(undefined),
  memory: (id: ThreadId, saved: { readonly model: string | null; readonly sequence: number }) => {
    const model = sources.models.find((capability) => capability.id === saved.model)

    return model && saved.sequence > 0
      ? Effect.map(readThreadMemory(sql, id), (memory) => memoryCharacters(model, sources, memory))
      : Effect.succeed(0)
  },
})
