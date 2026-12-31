import type { EstimateInput } from '@harness/agent-loop/history-compaction'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import type { ParentThreads } from '@harness/agent-loop/parent-threads'
import {
  inheritedProjection,
  makeRequestInheritance,
} from '@harness/agent-loop/request-inheritance'
import type { ThreadId } from '@harness/contracts/ids'
import type { SideChatAccess } from '@harness/contracts/side-chat'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { readThreadMemory } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'
import type { SqlClient } from 'effect/sql'

import { contextMeter, memoryCharacters, meteredModel, offeredDecide } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

type InheritingRow = Parameters<typeof contextMeter>[0] & {
  readonly sideAccess?: SideChatAccess | null
  readonly inheritedFrom?: ThreadId | null
  readonly inheritedThrough?: number | null
}

const heldProjections = 8

type EstimateBasis = {
  readonly from: ThreadId
  readonly through: number
  readonly model: ModelCapability
  readonly systemPrompt: string | null
}

const sameBasis = (left: EstimateBasis, right: EstimateBasis) =>
  left.from === right.from &&
  left.through === right.through &&
  left.model === right.model &&
  left.systemPrompt === right.systemPrompt

const makeProjections = () => {
  const held = new Map<
    ThreadId,
    { readonly basis: EstimateBasis; readonly projection: ReturnType<typeof inheritedProjection> }
  >()

  return (id: ThreadId, basis: EstimateBasis) => {
    const known = held.get(id)

    const current =
      known && sameBasis(known.basis, basis)
        ? known
        : { basis, projection: inheritedProjection(Option.some(basis.model)) }

    held.delete(id)

    held.set(id, current)

    for (const oldest of held.keys()) {
      if (held.size <= heldProjections) {
        break
      }

      held.delete(oldest)
    }

    return current.projection
  }
}

const inheritedEstimate = Effect.fnUntraced(function* (
  id: ThreadId,
  { sideAccess, inheritedFrom, inheritedThrough, systemPrompt }: InheritingRow,
  history: ReadonlyArray<ThreadEvent>,
  model: ModelCapability,
  parents: ParentThreads['Service'],
  projectionOf: ReturnType<typeof makeProjections>,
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
    projectionOf(id, {
      from: inheritedFrom,
      through: inheritedThrough,
      model,
      systemPrompt,
    }),
  )

  const inherited = yield* inheritance?.load(history) ?? Effect.succeed(undefined)

  return inheritance && ((source: EstimateInput) => inheritance.measure(inherited, source))
})

export const savedContextMeter = (
  sql: SqlClient.SqlClient,
  sources: MeterSources,
  parents: ParentThreads['Service'],
) => {
  const projectionOf = makeProjections()

  return {
    read: (id: ThreadId, row: InheritingRow, history: ReadonlyArray<ThreadEvent>) =>
      Effect.gen(function* () {
        const model = meteredModel(row, history, sources)

        if (!model) {
          return undefined
        }

        const memory = yield* readThreadMemory(sql, id)

        const estimate = yield* Effect.option(
          inheritedEstimate(id, row, history, model, parents, projectionOf),
        )

        return Option.isNone(estimate)
          ? undefined
          : contextMeter(row, history, sources, memory, estimate.value)
      }),
    memory: (id: ThreadId, saved: { readonly model: string | null; readonly sequence: number }) => {
      const model = sources.models.find((capability) => capability.id === saved.model)

      return model && saved.sequence > 0
        ? Effect.map(readThreadMemory(sql, id), (memory) => ({
            characters: memoryCharacters(model, sources, memory),
            decide: offeredDecide(sources, memory) !== undefined,
          }))
        : Effect.succeed({ characters: 0, decide: false })
    },
  }
}
