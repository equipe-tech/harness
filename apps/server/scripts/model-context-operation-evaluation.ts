import { ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import type { DifferenceLog } from './model-context-diff.ts'
import type { Site, Step } from './model-context-evaluation.ts'
import type { ReferenceHelpers } from './model-context-implementation.ts'
import type { ToolSet } from './model-context-inputs.ts'
import { makeInstructionProbe } from './model-context-instructions.ts'
import { operationChecks } from './model-context-operation-checks.ts'
import type { EventSource } from './model-context-operation-checks.ts'
import { makeOperationCoverage } from './model-context-operation-coverage.ts'
import { operationFacts } from './model-context-operation-facts.ts'
import type { OperationFacts } from './model-context-operation-facts.ts'
import type { Operations } from './model-context-operations.ts'
import type { Point } from './model-context-points.ts'
import { pairMap } from './model-context-timings.ts'
import type { Pair, Side } from './model-context-timings.ts'

const pointsPerInstructionRound = 3

export const makeOperationSession = (
  operations: Pair<Operations>,
  helpers: ReferenceHelpers,
  inputLimit: number,
  toolSet: ToolSet,
  threadId: string,
) => {
  const checks = operationChecks.filter(
    ({ name }) =>
      operations.reference.functions[name] !== undefined &&
      operations.candidate.functions[name] !== undefined,
  )

  const probe = (side: Side) => {
    const { functions, runtime } = operations[side]
    const loader = functions.instructionLoader

    return (
      loader &&
      makeInstructionProbe(runtime, loader, toolSet.fileOperations, ThreadId.make(threadId))
    )
  }

  const reference = probe('reference')
  const candidate = probe('candidate')

  return {
    operations,
    checks,
    helpers,
    inputLimit,
    instructions: reference && candidate ? { reference, candidate } : undefined,
    coverage: makeOperationCoverage(),
  }
}

export type OperationSession = ReturnType<typeof makeOperationSession>

type OperationPoint = {
  readonly where: Point | undefined
  readonly ordinal: number
  readonly stored: ReadonlyArray<ThreadEvent>
  readonly planned: Pair<ReadonlyArray<ThreadEvent>>
  readonly runId: Pair<RunId>
}

type Comparison = {
  readonly session: OperationSession
  readonly step: Step
  readonly differences: DifferenceLog<Site>
  readonly where: Point | undefined
}

const runChecks = (
  { session, step, differences, where }: Comparison,
  source: EventSource,
  events: Pair<ReadonlyArray<ThreadEvent>>,
) => {
  const facts = operationFacts(session.helpers, events.reference, session.inputLimit)

  for (const check of session.checks) {
    if (!check.sources.includes(source)) {
      continue
    }

    const field = `${source}.${check.name}`

    const outcome = step(field, (_implementation, side) =>
      check.run(session.operations[side].functions, { events: events[side], facts }),
    )

    if (where) {
      differences.compare(
        where,
        field,
        pairMap(outcome, (result) => result?.value),
      )

      session.coverage.recordFlags(source, outcome.reference?.flags() ?? [])
    }
  }

  return facts
}

const runInstructions = (
  { session, step, differences, where }: Comparison,
  point: OperationPoint,
  facts: OperationFacts,
) => {
  const probes = session.instructions

  if (probes === undefined) {
    return
  }

  const request = {
    round: Math.floor(point.ordinal / pointsPerInstructionRound),
    delivered: facts.delivered,
  }

  const loaded = step('planned.instructionLoader', (_implementation, side) =>
    probes[side](point.planned[side], point.runId[side], request),
  )

  if (where === undefined) {
    return
  }

  differences.compare(
    where,
    'planned.instructionLoader.touched',
    pairMap(loaded, ({ touched }) => touched),
  )

  differences.compare(
    where,
    'planned.instructionLoader.appended',
    pairMap(loaded, ({ appended }) => appended),
  )

  differences.compare(
    where,
    'planned.instructionLoader.events',
    pairMap(loaded, ({ events }) => events),
  )

  session.coverage.recordInstructions(loaded.reference)
}

export const evaluateOperations = (comparison: Comparison, point: OperationPoint) => {
  const { stored, planned } = point

  const accepted =
    planned.reference.length > stored.length || planned.candidate.length > stored.length

  const facts = runChecks(comparison, 'stored', { reference: stored, candidate: stored })

  if (accepted) {
    runChecks(comparison, 'planned', planned)
  }

  runInstructions(comparison, point, facts)

  if (comparison.where) {
    comparison.session.coverage.recordPoint(accepted)
  }
}
