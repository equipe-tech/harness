import { join } from 'node:path'

import type {
  DirectoryInstructions,
  instructionLoader,
} from '@harness/agent-loop/directory-instructions'
import type {
  closeOpenTasks,
  projectStaleWork,
  projectStoppedTasks,
  taskContinuation,
} from '@harness/agent-loop/task-delegation'
import type {
  isQueuedInput,
  pendingInput,
  recoverCells,
  recoveryEvents,
  replayDecision,
  requiredAccount,
  runAccount,
  runBindings,
  submittedInput,
} from '@harness/agent-loop/thread-projections'
import type {
  delegatedWorkers,
  latestResponseSequence,
  projectOpenTasks,
  projectPendingCalls,
  projectPendingQuestion,
  projectRunTasks,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import type { openCommandSessions } from '@harness/tools/command-session-closure'
import type { Effect, Layer } from 'effect'

import type { cellInventory } from '../../../packages/agent-loop/src/cell-collection.ts'
import type { withheldThrough } from '../../../packages/agent-loop/src/request-attachments.ts'
import type { retainedSessions } from '../../../packages/agent-loop/src/run-notes.ts'
import type { toolProgress } from '../../../packages/agent-loop/src/tool-history.ts'
import { packageModule, rootModule } from './model-context-implementation.ts'
import type { Pair } from './model-context-timings.ts'

export type OperationFunctions = {
  readonly pendingInput: typeof pendingInput
  readonly isQueuedInput: typeof isQueuedInput
  readonly submittedInput: typeof submittedInput
  readonly runBindings: typeof runBindings
  readonly runAccount: typeof runAccount
  readonly requiredAccount: typeof requiredAccount
  readonly recoveryEvents: typeof recoveryEvents
  readonly recoverCells: typeof recoverCells
  readonly replayDecision: typeof replayDecision
  readonly projectThreadRun: typeof projectThreadRun
  readonly projectPendingQuestion: typeof projectPendingQuestion
  readonly projectRunTasks: typeof projectRunTasks
  readonly projectOpenTasks: typeof projectOpenTasks
  readonly projectPendingCalls: typeof projectPendingCalls
  readonly latestResponseSequence: typeof latestResponseSequence
  readonly delegatedWorkers: typeof delegatedWorkers
  readonly taskContinuation: typeof taskContinuation
  readonly projectStoppedTasks: typeof projectStoppedTasks
  readonly closeOpenTasks: typeof closeOpenTasks
  readonly projectStaleWork: typeof projectStaleWork
  readonly cellInventory: typeof cellInventory
  readonly toolProgress: typeof toolProgress
  readonly retainedSessions: typeof retainedSessions
  readonly withheldThrough: typeof withheldThrough
  readonly openCommandSessions: typeof openCommandSessions
  readonly instructionLoader: typeof instructionLoader
}

export type OperationName = keyof OperationFunctions

const source = 'packages/agent-loop/src'

const operationModules: ReadonlyArray<readonly [string, ReadonlyArray<OperationName>]> = [
  [
    `${source}/thread-projections.ts`,
    [
      'pendingInput',
      'isQueuedInput',
      'submittedInput',
      'runBindings',
      'runAccount',
      'requiredAccount',
      'recoveryEvents',
      'recoverCells',
      'replayDecision',
    ],
  ],
  [
    `${source}/thread-status.ts`,
    [
      'projectThreadRun',
      'projectPendingQuestion',
      'projectRunTasks',
      'projectOpenTasks',
      'projectPendingCalls',
      'latestResponseSequence',
      'delegatedWorkers',
    ],
  ],
  [
    `${source}/task-delegation.ts`,
    ['taskContinuation', 'projectStoppedTasks', 'closeOpenTasks', 'projectStaleWork'],
  ],
  [`${source}/cell-collection.ts`, ['cellInventory']],
  [`${source}/tool-history.ts`, ['toolProgress']],
  [`${source}/run-notes.ts`, ['retainedSessions']],
  [`${source}/request-attachments.ts`, ['withheldThrough']],
  ['packages/tools/src/command-session-closure.ts', ['openCommandSessions']],
  [`${source}/directory-instructions.ts`, ['instructionLoader']],
]

const operationNames = operationModules.flatMap(([, names]) => names)

const exportsName = <K extends OperationName>(
  module: unknown,
  name: K,
): module is Pick<OperationFunctions, K> =>
  typeof module === 'object' && module !== null && name in module

const presentFunctions = async (path: string, names: ReadonlyArray<OperationName>) => {
  const functions: Partial<OperationFunctions> = {}

  if (!(await Bun.file(path).exists())) {
    return functions
  }

  const module: unknown = await import(path)

  for (const name of names) {
    if (exportsName(module, name)) {
      Object.assign(functions, { [name]: module[name] })
    }
  }

  return functions
}

type InstructionServices = {
  readonly DirectoryInstructions: typeof DirectoryInstructions
}

const loadRuntime = (root: string) =>
  Promise.all([
    packageModule<{ readonly Effect: typeof Effect; readonly Layer: typeof Layer }>(
      root,
      'effect',
      ['Effect', 'Layer'],
    ),
    rootModule<{ readonly ThreadStore: typeof ThreadStore }>(root, `${source}/thread-store.ts`, [
      'ThreadStore',
    ]),
    rootModule<{ readonly ToolWorkingDirectory: typeof ToolWorkingDirectory }>(
      root,
      `${source}/tool-registry.ts`,
      ['ToolWorkingDirectory'],
    ),
  ])

const exportsServices = (module: unknown): module is InstructionServices =>
  typeof module === 'object' && module !== null && 'DirectoryInstructions' in module

const loadInstructionServices = async (root: string): Promise<Partial<InstructionServices>> => {
  const path = join(root, `${source}/directory-instructions.ts`)

  if (!(await Bun.file(path).exists())) {
    return {}
  }

  const module: unknown = await import(path)

  return exportsServices(module) ? { DirectoryInstructions: module.DirectoryInstructions } : {}
}

const loadFunctions = async (root: string) => {
  const modules = await Promise.all(
    operationModules.map(([path, names]) => presentFunctions(join(root, path), names)),
  )

  const functions: Partial<OperationFunctions> = {}

  for (const module of modules) {
    Object.assign(functions, module)
  }

  return functions
}

export const loadOperations = async (root: string) => {
  const [loaded, [effect, store, registry], instructions] = await Promise.all([
    loadFunctions(root),
    loadRuntime(root),
    loadInstructionServices(root),
  ])

  const { instructionLoader: loader, ...others } = loaded
  const { DirectoryInstructions: service } = instructions

  const functions: Partial<OperationFunctions> =
    service && loader ? { ...others, instructionLoader: loader } : others

  return {
    functions,
    runtime: {
      Effect: effect.Effect,
      Layer: effect.Layer,
      ThreadStore: store.ThreadStore,
      ToolWorkingDirectory: registry.ToolWorkingDirectory,
      DirectoryInstructions: service,
    },
  }
}

export type Operations = Awaited<ReturnType<typeof loadOperations>>

export type InstructionRuntime = Operations['runtime']

export const missingOperations = (operations: Pair<Operations>) =>
  operationNames.flatMap((name) =>
    (['reference', 'candidate'] as const).flatMap((side) =>
      operations[side].functions[name] === undefined ? [{ name, side }] : [],
    ),
  )
