import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure, ToolRegistry } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import {
  ThreadCatalog,
  threadCatalogLayer,
  runtimeToolDefinitions,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import { makeWorkToolsLayer } from '@harness/tools/work-tools'
import { Context, Effect, Layer } from 'effect'

import { makeRenameBranch } from '../src/rename-branch.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from '../src/worktree-reclaim.ts'
import { benchmarkModel, execCode, execResult } from './agent-loop-workload.ts'

export type ToolVariant = 'code-mode' | 'simulated'

type Catalog = ReturnType<typeof codeModeCatalog>

const simulatedExec = (catalog: Catalog, output: string): Catalog => ({
  ...catalog,
  exec: {
    definition: catalog.exec.definition,
    bind: () =>
      catalog.exec.bind(({ code }) =>
        code === execCode
          ? Effect.succeed(output)
          : Effect.fail(new ToolFailure({ message: `Unexpected script: ${code}` })),
      ),
  },
})

const simulatedToolLoop = (
  database: string,
  models: ReadonlyArray<ModelCapability>,
  renameBranch: Tool,
  output: string,
) => {
  const registry = makeWorkToolsLayer(renameBranch).pipe(Layer.provide(BunServices.layer))

  return Effect.map(ToolRegistry, ({ definitions }) => {
    const catalog = simulatedExec(codeModeCatalog(definitions, models), output)

    const worker = simulatedExec(
      codeModeCatalog(definitions.filter(({ name }) => name !== renameBranch.definition.name)),
      output,
    )

    return AgentLoop.layerWithCatalog((delegates) => (delegates ? catalog : worker)).pipe(
      Layer.provide(registry),
    )
  }).pipe(
    Effect.provide(registry),
    Effect.provide([ThreadStore.sqlite(database), workToolServices(database)]),
  )
}

export const benchmarkTools = (database: string, variant: ToolVariant) =>
  Effect.gen(function* () {
    const catalog = yield* Layer.build(threadCatalogLayer(database))
    const threads = Context.get(catalog, ThreadCatalog)
    const layer = Layer.succeedContext(catalog)

    const reclaim = yield* Layer.build(
      worktreeReclaimLayer().pipe(Layer.provide([layer, BunServices.layer])),
    )

    const renameBranch = makeRenameBranch(threads, Context.get(reclaim, WorktreeReclaim))

    const loop = yield* variant === 'code-mode'
      ? Effect.map(
          runtimeToolDefinitions(database, [benchmarkModel], renameBranch),
          (tools) => tools.loop,
        )
      : simulatedToolLoop(database, [benchmarkModel], renameBranch, execResult)

    return { catalog: layer, threads, loop }
  })
