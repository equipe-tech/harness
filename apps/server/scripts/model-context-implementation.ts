import { join } from 'node:path'

import type { estimateContext, planCompaction } from '@harness/agent-loop/history-compaction'
import type {
  contextMessages,
  modelContext,
  pendingInput,
  requiredAccount,
  runAccount,
  withAcceptedInput,
} from '@harness/agent-loop/thread-projections'
import type {
  latestResponseSequence,
  projectOpenTasks,
  projectRunTasks,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import type { callKey } from '../../../packages/agent-loop/src/cell-collection.ts'
import type { promptCharacters } from '../../../packages/agent-loop/src/prompt-characters.ts'
import type {
  projectRequestInput,
  withheldThrough,
} from '../../../packages/agent-loop/src/request-attachments.ts'
import type { taskInputs } from '../../../packages/agent-loop/src/task-delegation.ts'

const hasExports = <M>(module: unknown, names: ReadonlyArray<keyof M & string>): module is M =>
  typeof module === 'object' && module !== null && names.every((name) => name in module)

const loadModule = async <M>(path: string, names: ReadonlyArray<keyof M & string>): Promise<M> => {
  const module: unknown = await import(path)

  if (!hasExports<M>(module, names)) {
    throw new Error(`${path} must export ${names.join(', ')}`)
  }

  return module
}

export const rootModule = <M>(
  root: string,
  path: string,
  names: ReadonlyArray<keyof M & string>,
): Promise<M> => loadModule<M>(join(root, path), names)

export const packageModule = <M>(
  root: string,
  specifier: string,
  names: ReadonlyArray<keyof M & string>,
): Promise<M> => loadModule<M>(Bun.resolveSync(specifier, join(root, 'packages/agent-loop')), names)

const source = 'packages/agent-loop/src'

type Projections = {
  readonly modelContext: typeof modelContext
  readonly contextMessages: typeof contextMessages
  readonly withAcceptedInput: typeof withAcceptedInput
  readonly pendingInput: typeof pendingInput
  readonly runAccount: typeof runAccount
  readonly requiredAccount: typeof requiredAccount
}

export const loadImplementation = async (root: string) => {
  const [projections, attachments, compaction, status] = await Promise.all([
    rootModule<Projections>(root, `${source}/thread-projections.ts`, [
      'modelContext',
      'contextMessages',
      'withAcceptedInput',
      'pendingInput',
      'runAccount',
      'requiredAccount',
    ]),
    rootModule<{
      readonly projectRequestInput: typeof projectRequestInput
      readonly withheldThrough: typeof withheldThrough
    }>(root, `${source}/request-attachments.ts`, ['projectRequestInput', 'withheldThrough']),
    rootModule<{
      readonly estimateContext: typeof estimateContext
      readonly planCompaction: typeof planCompaction
    }>(root, `${source}/history-compaction.ts`, ['estimateContext', 'planCompaction']),
    rootModule<{ readonly projectThreadRun: typeof projectThreadRun }>(
      root,
      `${source}/thread-status.ts`,
      ['projectThreadRun'],
    ),
  ])

  return { root, projections, attachments, compaction, status }
}

export type Implementation = Awaited<ReturnType<typeof loadImplementation>>

type CellInventory = (events: ReadonlyArray<ThreadEvent>) => {
  readonly uncollected: ReadonlyMap<string, { readonly owner: string }>
}

export const loadReferenceHelpers = async (root: string) => {
  const [cells, status, prompt, delegation] = await Promise.all([
    rootModule<{ readonly cellInventory: CellInventory; readonly callKey: typeof callKey }>(
      root,
      `${source}/cell-collection.ts`,
      ['cellInventory', 'callKey'],
    ),
    rootModule<{
      readonly projectThreadRun: typeof projectThreadRun
      readonly projectRunTasks: typeof projectRunTasks
      readonly projectOpenTasks: typeof projectOpenTasks
      readonly latestResponseSequence: typeof latestResponseSequence
    }>(root, `${source}/thread-status.ts`, [
      'projectThreadRun',
      'projectRunTasks',
      'projectOpenTasks',
      'latestResponseSequence',
    ]),
    rootModule<{ readonly promptCharacters: typeof promptCharacters }>(
      root,
      `${source}/prompt-characters.ts`,
      ['promptCharacters'],
    ),
    rootModule<{ readonly taskInputs: typeof taskInputs }>(root, `${source}/task-delegation.ts`, [
      'taskInputs',
    ]),
  ])

  return {
    cellInventory: cells.cellInventory,
    callKey: cells.callKey,
    projectThreadRun: status.projectThreadRun,
    projectRunTasks: status.projectRunTasks,
    projectOpenTasks: status.projectOpenTasks,
    latestResponseSequence: status.latestResponseSequence,
    promptCharacters: prompt.promptCharacters,
    taskInputs: delegation.taskInputs,
  }
}

export type ReferenceHelpers = Awaited<ReturnType<typeof loadReferenceHelpers>>
