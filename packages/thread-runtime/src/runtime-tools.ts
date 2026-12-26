import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop, CellWorkerPool } from '@harness/agent-loop/agent-loop'
import { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
import { canonicalDatabase } from '@harness/agent-loop/database-path'
import { DirectoryInstructions } from '@harness/agent-loop/directory-instructions'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { readOnlyDefinitions, ToolRegistry } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { CommandSessions } from '@harness/tools/command-sessions'
import { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import { ThreadWatches, watchToolName } from '@harness/tools/watch-tool'
import { makeWorkTools } from '@harness/tools/work-tools'
import { Effect, Layer } from 'effect'

import { memoryReader } from './memory-reader.ts'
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
  Layer.mergeAll(
    patchLocks(filename),
    commands,
    CellWorkerPool.layer,
    DirectoryInstructions.layer,
    memoryReader(filename),
    threadReferences(filename),
  ).pipe(Layer.provideMerge(BunServices.layer))

export const workLoop = AgentLoop.make().pipe(
  Effect.provideServiceEffect(ToolRegistry, makeWorkTools()),
)

export const runtimeToolDefinitions = (
  filename: string,
  models: ReadonlyArray<ModelCapability>,
  renameBranch?: Tool,
) => {
  const registry = renameBranch ? makeWorkTools(renameBranch) : makeWorkTools()

  return Effect.map(registry, (built) => {
    const { definitions } = built
    const catalog = codeModeCatalog(definitions, models)

    const reserved = new Set([watchToolName, renameBranch?.definition.name])
    const worker = codeModeCatalog(definitions.filter(({ name }) => !reserved.has(name)))

    return {
      hasRecall: catalog.hasRecall,
      coordinator: catalog.coordinator,
      worker: worker.worker,
      readOnlyWorker: codeModeCatalog(readOnlyDefinitions(built)).worker,
      loop: AgentLoop.make((delegates) => (delegates ? catalog : worker)).pipe(
        Effect.provideServiceEffect(ToolRegistry, registry),
      ),
    }
  }).pipe(
    Effect.provide([
      ThreadStore.sqlite(filename),
      workToolServices(filename),
      Layer.succeed(ThreadWatches, ThreadWatches.unavailable),
    ]),
  )
}

export type RuntimeLoop = Effect.Success<ReturnType<typeof runtimeToolDefinitions>>['loop']
