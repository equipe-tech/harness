import type { BunServices } from '@effect/platform-bun'
import type { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type {
  registryFileOperations,
  Tool,
  ToolDefinition,
  ToolRegistry,
} from '@harness/agent-loop/tool-registry'
import type { CommandSessions } from '@harness/tools/command-sessions'
import type { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import type { makeWorkToolsLayer } from '@harness/tools/work-tools'
import type { Effect, Layer, Schema } from 'effect'

import type { EventRow, toEvent } from '../../../packages/agent-loop/src/saved-thread-history.ts'
import type { claudeModels } from '../../../packages/provider-claude/src/claude-models.ts'
import type { codexModels } from '../../../packages/provider-codex/src/codex-models.ts'
import type { benchmarkModel } from './agent-loop-workload.ts'
import { packageModule, rootModule } from './model-context-implementation.ts'

export type HistorySource = 'snapshot' | 'saved' | 'synthetic'

export type ToolSet = {
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly fileOperations: ReturnType<typeof registryFileOperations>
}

export type StoredRow = {
  readonly sequence: number
  readonly recordedAt: number | null
  readonly payload: string
}

const loadRuntime = (root: string) =>
  Promise.all([
    packageModule<{
      readonly Effect: typeof Effect
      readonly Layer: typeof Layer
      readonly Schema: typeof Schema
    }>(root, 'effect', ['Effect', 'Layer', 'Schema']),
    packageModule<{ readonly BunServices: typeof BunServices }>(root, '@effect/platform-bun', [
      'BunServices',
    ]),
    rootModule<{ readonly ThreadStore: typeof ThreadStore }>(
      root,
      'packages/agent-loop/src/thread-store.ts',
      ['ThreadStore'],
    ),
    rootModule<{ readonly CommandSessions: typeof CommandSessions }>(
      root,
      'packages/tools/src/command-sessions.ts',
      ['CommandSessions'],
    ),
    rootModule<{ readonly FileMutationLocks: typeof FileMutationLocks }>(
      root,
      'packages/tools/src/file-mutation-locks.ts',
      ['FileMutationLocks'],
    ),
  ])

const loadTools = (root: string) =>
  Promise.all([
    rootModule<{ readonly makeWorkToolsLayer: typeof makeWorkToolsLayer }>(
      root,
      'packages/tools/src/work-tools.ts',
      ['makeWorkToolsLayer'],
    ),
    rootModule<{
      readonly ToolRegistry: typeof ToolRegistry
      readonly registryFileOperations: typeof registryFileOperations
    }>(root, 'packages/agent-loop/src/tool-registry.ts', [
      'ToolRegistry',
      'registryFileOperations',
    ]),
    rootModule<{ readonly codeModeCatalog: typeof codeModeCatalog }>(
      root,
      'packages/agent-loop/src/code-mode-tools.ts',
      ['codeModeCatalog'],
    ),
    rootModule<{ readonly makeRenameBranch: () => Tool }>(
      root,
      'apps/server/src/rename-branch.ts',
      ['makeRenameBranch'],
    ),
  ])

const loadData = (root: string) =>
  Promise.all([
    rootModule<{ readonly EventRow: typeof EventRow; readonly toEvent: typeof toEvent }>(
      root,
      'packages/agent-loop/src/saved-thread-history.ts',
      ['EventRow', 'toEvent'],
    ),
    rootModule<{ readonly claudeModels: typeof claudeModels }>(
      root,
      'packages/provider-claude/src/claude-models.ts',
      ['claudeModels'],
    ),
    rootModule<{ readonly codexModels: typeof codexModels }>(
      root,
      'packages/provider-codex/src/codex-models.ts',
      ['codexModels'],
    ),
    rootModule<{ readonly benchmarkModel: typeof benchmarkModel }>(
      root,
      'apps/server/scripts/agent-loop-workload.ts',
      ['benchmarkModel'],
    ),
  ])

const loadRegistry = async (root: string) => {
  const [[effect, platform, store, sessions, locks], [work, registry, codeMode, rename]] =
    await Promise.all([loadRuntime(root), loadTools(root)])

  const { Effect, Layer } = effect
  const renameBranch = rename.makeRenameBranch()

  const services = Layer.mergeAll(
    Layer.mock(store.ThreadStore)({}),
    locks.FileMutationLocks.layer,
    sessions.CommandSessions.layer,
  ).pipe(Layer.provide(platform.BunServices.layer))

  const workTools = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* registry.ToolRegistry
    }).pipe(
      Effect.provide(
        work
          .makeWorkToolsLayer(renameBranch)
          .pipe(Layer.provide([services, platform.BunServices.layer])),
      ),
    ),
  )

  return { effect, workTools, registry, codeMode, renamed: renameBranch.definition.name }
}

export const loadInputs = async (root: string) => {
  const [{ effect, workTools, registry, codeMode, renamed }, [saved, claude, codex, workload]] =
    await Promise.all([loadRegistry(root), loadData(root)])

  const toolSets = (models: ReadonlyArray<ModelCapability>) => {
    const { definitions } = workTools
    const coordinator = codeMode.codeModeCatalog(definitions, models)
    const worker = codeMode.codeModeCatalog(definitions.filter(({ name }) => name !== renamed))

    return {
      coordinator: {
        tools: coordinator.coordinator,
        fileOperations: registry.registryFileOperations(coordinator.workTools(workTools)),
      },
      worker: {
        tools: worker.worker,
        fileOperations: registry.registryFileOperations(worker.workTools(workTools)),
      },
    }
  }

  const providerModels = [...codex.codexModels, ...claude.claudeModels]

  const sets = {
    snapshot: toolSets([workload.benchmarkModel]),
    saved: toolSets(providerModels),
  }

  const imageRequestByteLimit = Math.max(
    ...providerModels.map((model) => (model.imageInput ? model.imageRequestByteLimit : 0)),
  )

  const decodeRow = effect.Schema.decodeUnknownSync(saved.EventRow)

  return {
    imageRequestByteLimit,
    toolSet: (source: HistorySource, delegates: boolean): ToolSet => {
      const set = source === 'snapshot' ? sets.snapshot : sets.saved

      return delegates ? set.coordinator : set.worker
    },
    decodeEvent: (row: StoredRow) => saved.toEvent(decodeRow(row)),
  }
}

export type Inputs = Awaited<ReturnType<typeof loadInputs>>
