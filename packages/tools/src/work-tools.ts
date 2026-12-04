import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import { Effect, Layer } from 'effect'

import { makeApplyPatch } from './apply-patch.ts'
import { makeCommandTools } from './command-tools.ts'
import { read } from './read.ts'
import { makeSearchTools } from './search-tools.ts'

export const workToolsLayer = Layer.effect(
  ToolRegistry,
  Effect.gen(function* () {
    const applyPatch = yield* makeApplyPatch
    const search = yield* makeSearchTools
    const commands = yield* makeCommandTools

    return ToolRegistry.make([read, applyPatch, ...search, ...commands])
  }),
)
