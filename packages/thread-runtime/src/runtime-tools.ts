import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop, CellWorkerPool } from '@harness/agent-loop/agent-loop'
import { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { canonicalDatabase } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { CommandSessions } from '@harness/tools/command-sessions'
import { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import { makeWorkToolsLayer, workToolsLayer } from '@harness/tools/work-tools'
import { Effect, Layer } from 'effect'

import { threadReferences } from './thread-references.ts'

const patchLocks = (filename: string) =>
  Layer.unwrap(
    canonicalDatabase(filename).pipe(
      Effect.map((database) =>
        FileMutationLocks.layerDirectory(join(dirname(database), 'patch-locks')),
      ),
    ),
  )

export const workToolServices = (filename: string, commands = CommandSessions.layer) =>
  Layer.mergeAll(patchLocks(filename), commands, CellWorkerPool.layer).pipe(
    Layer.provide(BunServices.layer),
  )

export const workTools = (filename: string, renameBranch?: Tool) =>
  (renameBranch ? makeWorkToolsLayer(renameBranch) : workToolsLayer).pipe(
    Layer.provide([BunServices.layer, threadReferences(filename)]),
  )

export const runtimeToolDefinitions = (
  filename: string,
  models: ReadonlyArray<ModelCapability>,
  renameBranch?: Tool,
) => {
  const registry = workTools(filename, renameBranch)

  return Effect.map(ToolRegistry, ({ definitions }) => {
    const catalog = codeModeCatalog(definitions, models)

    const worker = renameBranch
      ? codeModeCatalog(definitions.filter(({ name }) => name !== renameBranch.definition.name))
      : catalog

    return {
      hasRecall: catalog.hasRecall,
      coordinator: catalog.coordinator,
      worker: worker.worker,
      loop: AgentLoop.layerWithCatalog((delegates) => (delegates ? catalog : worker)).pipe(
        Layer.provide(registry),
      ),
    }
  }).pipe(
    Effect.provide(registry),
    Effect.provide([ThreadStore.sqlite(filename), workToolServices(filename)]),
  )
}

export type RuntimeLoop = Effect.Success<ReturnType<typeof runtimeToolDefinitions>>['loop']
