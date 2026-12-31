import type { InstructionFile, ThreadEventData } from '@harness/contracts/thread-event'

import { bump, tally } from './model-context-message-census.ts'
import type { EventSource } from './model-context-operation-checks.ts'

export type LineageStep = 'load' | 'extension' | 'reload'

type InstructionResult = {
  readonly touched: ReadonlyArray<ReadonlyArray<string>>
  readonly appended: ReadonlyArray<ThreadEventData>
  readonly found: number
}

const pointFlags = [
  'pendingInput',
  'queuedInput',
  'submittedInput',
  'runBindings',
  'requiredAccount',
  'recoveryEvents',
  'recoverCells',
  'replayDecisionContinue',
  'replayDecisionEnd',
  'replayDecisionNone',
  'runFailure',
  'pendingQuestion',
  'openTasks',
  'pendingWorkerCalls',
  'closedTasks',
  'delegatedWorkers',
  'taskContinuationIdle',
  'taskContinuationReady',
  'taskContinuationWaiting',
  'stoppedTasks',
  'closedOpenTasks',
  'staleRun',
  'staleInputs',
  'runningCells',
  'uncollectedCells',
  'startedCalls',
  'retainedSessions',
  'openCommandSessions',
]

const appendedFiles = (appended: ReadonlyArray<ThreadEventData>) =>
  appended.flatMap((data): ReadonlyArray<InstructionFile> =>
    data._tag === 'InstructionsLoaded' ? data.files : [],
  )

export const makeOperationCoverage = () => {
  const counts = {
    points: tally(['evaluated', 'acceptedInput']),
    stored: tally(pointFlags),
    planned: tally(pointFlags),
    instructions: tally(['touched', 'found', 'loaded', 'files', 'changedFiles', 'filtered']),
    lineage: tally(['load', 'extension', 'reload']),
  }

  const recordPoint = (accepted: boolean) => {
    bump(counts.points, 'evaluated')

    bump(counts.points, 'acceptedInput', accepted ? 1 : 0)
  }

  const recordFlags = (source: EventSource, flags: ReadonlyArray<string>) => {
    for (const flag of flags) {
      bump(counts[source], flag)
    }
  }

  const recordInstructions = ({ touched, appended, found }: InstructionResult) => {
    const files = appendedFiles(appended)

    bump(counts.instructions, 'touched', touched.length > 0 ? 1 : 0)

    bump(counts.instructions, 'found', found > 0 ? 1 : 0)

    bump(counts.instructions, 'loaded', files.length > 0 ? 1 : 0)

    bump(counts.instructions, 'files', files.length)

    bump(counts.instructions, 'changedFiles', files.filter(({ changed }) => changed).length)

    bump(counts.instructions, 'filtered', found > files.length ? 1 : 0)
  }

  const recordLineage = (step: LineageStep) => bump(counts.lineage, step)

  return {
    recordPoint,
    recordFlags,
    recordInstructions,
    recordLineage,
    summary: () => counts,
  }
}
