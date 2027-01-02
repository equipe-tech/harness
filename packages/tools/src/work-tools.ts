import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { Effect, Layer, Option } from 'effect'

import { makeApplyPatch } from './apply-patch.ts'
import { makeCommandTools } from './command-tools.ts'
import { read } from './read.ts'
import { makeRecall } from './recall.ts'
import { makeSearchTools } from './search-tools.ts'
import { updatePlan } from './update-plan.ts'
import { makeWatchTool, ThreadWatches } from './watch-tool.ts'

export { ThreadReferences } from './session-recall.ts'

export const makeWorkTools = (...additional: ReadonlyArray<Tool>) =>
  Effect.gen(function* () {
    const applyPatch = yield* makeApplyPatch
    const search = yield* makeSearchTools
    const commands = yield* makeCommandTools
    const recall = yield* makeRecall
    const watches = Option.toArray(yield* Effect.serviceOption(ThreadWatches))

    return ToolRegistry.make([
      read,
      applyPatch,
      ...search,
      ...commands,
      ...watches.map(makeWatchTool),
      recall,
      updatePlan,
      ...additional,
    ])
  })

export const makeWorkToolsLayer = (...additional: ReadonlyArray<Tool>) =>
  Layer.effect(ToolRegistry, makeWorkTools(...additional))
