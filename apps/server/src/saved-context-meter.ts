import type { EstimateInput } from '@harness/agent-loop/history-compaction'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import type { ParentThreads } from '@harness/agent-loop/parent-threads'
import { makeRequestInheritance } from '@harness/agent-loop/request-inheritance'
import type { ThreadId } from '@harness/contracts/ids'
import type { SideChatAccess } from '@harness/contracts/side-chat'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { readThreadMemory } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'
import type { SqlClient } from 'effect/sql'

import { contextMeter, memoryCharacters, meteredModel } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

type InheritingRow = Parameters<typeof contextMeter>[0] & {
  readonly sideAccess?: SideChatAccess | null
  readonly inheritedFrom?: ThreadId | null
  readonly inheritedThrough?: number | null
}

const inheritedEstimate = Effect.fnUntraced(function* (
  { sideAccess, inheritedFrom, inheritedThrough }: InheritingRow,
  history: ReadonlyArray<ThreadEvent>,
  model: ModelCapability,
  parents: ParentThreads['Service'],
) {
  if (!inheritedFrom || typeof inheritedThrough !== 'number') {
    return undefined
  }

  const inheritance = makeRequestInheritance(
    {
      inherited: { from: inheritedFrom, through: inheritedThrough },
      ...(sideAccess && { sideChat: sideAccess }),
    },
    Option.some(model),
    parents,
  )

  const inherited = yield* inheritance?.load(history) ?? Effect.succeed(undefined)

  return inheritance && ((source: EstimateInput) => inheritance.measure(inherited, source))
})

export const savedContextMeter = (
  sql: SqlClient.SqlClient,
  sources: MeterSources,
  parents: ParentThreads['Service'],
) => ({
  read: (id: ThreadId, row: InheritingRow, history: ReadonlyArray<ThreadEvent>) =>
    Effect.gen(function* () {
      const model = meteredModel(row, history, sources)

      if (!model) {
        return undefined
      }

      const memory = yield* readThreadMemory(sql, id)
      const estimate = yield* Effect.option(inheritedEstimate(row, history, model, parents))

      return Option.isNone(estimate)
        ? undefined
        : contextMeter(row, history, sources, memory, estimate.value)
    }),
  memory: (id: ThreadId, saved: { readonly model: string | null; readonly sequence: number }) => {
    const model = sources.models.find((capability) => capability.id === saved.model)

    return model && saved.sequence > 0
      ? Effect.map(readThreadMemory(sql, id), (memory) => memoryCharacters(model, sources, memory))
      : Effect.succeed(0)
  },
})
