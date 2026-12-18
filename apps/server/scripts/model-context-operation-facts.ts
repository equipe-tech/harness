import { InputId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import type { ReferenceHelpers } from './model-context-implementation.ts'
import { evenly } from './model-context-points.ts'

type RunRole = 'active' | 'last' | 'older'

export type OperationFacts = {
  readonly active: RunId | undefined
  readonly last: RunId | undefined
  readonly runs: ReadonlyArray<readonly [RunRole, RunId]>
  readonly queued: ReadonlyArray<InputId>
  readonly submitted: ReadonlyArray<InputId>
  readonly live: ReadonlyArray<InputId>
  readonly delivered: ReadonlyArray<readonly [string, string]>
}

const unknownInput = InputId.make('model-context-unknown-input')

const recentSubmissions = 3

const sampledIds = (ids: ReadonlyArray<InputId>, limit: number) => {
  if (ids.length <= limit) {
    return ids
  }

  const recent = Math.floor(limit / 2)

  return [...new Set([...evenly(ids, limit - recent), ...ids.slice(ids.length - recent)])]
}

const scanIdentifiers = (events: ReadonlyArray<ThreadEvent>) => {
  const queued = new Set<InputId>()
  const submitted = new Set<InputId>()
  const runs = new Set<RunId>()
  const delivered = new Map<string, string>()

  for (const event of events) {
    if (event._tag === 'InputQueued') {
      queued.add(event.inputId)

      submitted.add(event.inputId)
    } else if (event._tag === 'QuestionAnswered') {
      submitted.add(event.inputId)
    } else if (event._tag === 'InputAccepted') {
      runs.add(event.runId)
    } else if (event._tag === 'InstructionsLoaded') {
      for (const { path, text } of event.files) {
        delivered.set(path, text)
      }
    }
  }

  return { queued: [...queued], submitted: [...submitted], runs: [...runs], delivered }
}

const olderRun = (runs: ReadonlyArray<RunId>, recent: ReadonlyArray<RunId | undefined>) => {
  const earlier = runs.filter((runId) => !recent.includes(runId))

  return earlier.length > 0 ? earlier[Math.floor((earlier.length - 1) / 2)] : undefined
}

const runRoles = (roles: ReadonlyArray<readonly [RunRole, RunId | undefined]>) => {
  const seen = new Set<RunId>()

  return roles.flatMap(([role, runId]) => {
    if (runId === undefined || seen.has(runId)) {
      return []
    }

    seen.add(runId)

    return [[role, runId] as const]
  })
}

export const operationFacts = (
  helpers: ReferenceHelpers,
  events: ReadonlyArray<ThreadEvent>,
  inputLimit: number,
): OperationFacts => {
  const { runId: active, lastRunId: last } = helpers.projectThreadRun(events)
  const scanned = scanIdentifiers(events)
  const older = olderRun(scanned.runs, [active, last])

  const submitted = [
    ...scanned.submitted.slice(0, 1),
    ...scanned.submitted.slice(-recentSubmissions),
  ]

  return {
    active,
    last,
    runs: runRoles([
      ['active', active],
      ['last', last],
      ['older', older],
    ]),
    queued: [...sampledIds(scanned.queued, inputLimit), unknownInput],
    submitted: [...new Set([...submitted, unknownInput])],
    live: helpers.projectOpenTasks(events).flatMap(helpers.taskInputs),
    delivered: [...scanned.delivered],
  }
}
