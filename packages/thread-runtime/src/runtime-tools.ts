import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop, CellWorkerPool } from '@harness/agent-loop/agent-loop'
import { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
import { canonicalDatabase } from '@harness/agent-loop/database-path'
import { DirectoryInstructions } from '@harness/agent-loop/directory-instructions'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { readOnlyDefinitions, ToolRegistry } from '@harness/agent-loop/tool-registry'
import type { DecisionTool, Tool } from '@harness/agent-loop/tool-registry'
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

type BoardTool = { readonly tool: Tool; readonly enabled: () => boolean }

export const runtimeToolDefinitions = (
  filename: string,
  models: ReadonlyArray<ModelCapability>,
  renameBranch?: Tool,
  board?: BoardTool,
  decide?: DecisionTool,
) => {
  const coordinatorTools = [renameBranch, board?.tool].filter((tool) => tool !== undefined)
  const registry = makeWorkTools(...coordinatorTools)

  return Effect.map(registry, (built) => {
    const { definitions } = built
    const boardName = board?.tool.definition.name

    const catalog = codeModeCatalog(
      definitions.filter(({ name }) => name !== boardName),
      models,
    )

    const withBoard = board && codeModeCatalog(definitions, models)
    const coordinator = () => (withBoard && board.enabled() ? withBoard : catalog)

    const reserved = new Set([
      watchToolName,
      ...coordinatorTools.map(({ definition }) => definition.name),
    ])

    const worker = codeModeCatalog(definitions.filter(({ name }) => !reserved.has(name)))

    return {
      hasRecall: catalog.hasRecall,
      ...(decide && { decide: decide.definition }),
      get coordinator() {
        return coordinator().coordinator
      },
      worker: worker.worker,
      readOnlyWorker: codeModeCatalog(readOnlyDefinitions(built)).worker,
      loop: AgentLoop.make((delegates) => (delegates ? coordinator() : worker), decide).pipe(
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
