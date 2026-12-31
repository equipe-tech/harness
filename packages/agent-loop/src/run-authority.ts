import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { HashMap, Option } from 'effect'

import { operationalState } from './history-lineage.ts'
import { submittedInput } from './thread-projections.ts'

type Input = ReturnType<typeof submittedInput>

export const writtenByUser = (input: Input) =>
  input?._tag === 'InputQueued' && !input.origin && !input.background && !input.continuation

const acceptedEvents = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const state = operationalState(events)

  return state
    ? Option.getOrElse(HashMap.get(state.accepted, runId), () => []).map(({ event }) => event)
    : events.flatMap((event) =>
        event._tag === 'InputAccepted' && event.runId === runId ? [event] : [],
      )
}

export const runInputs = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  acceptedEvents(events, runId).map(({ inputId }) => submittedInput(events, inputId))

const grantsCoordination = (input: Input) =>
  writtenByUser(input) || (input?._tag === 'InputQueued' && input.mayCoordinate === true)

const plainContinue = (input: Input) =>
  input?._tag === 'InputQueued' && input.continuation === true && !input.background

const followsRequest = (input: Input) =>
  input?._tag === 'InputQueued' && (input.origin?.kind === 'Request' || input.mayNotify === true)

export type CoordinationScope = 'Full' | 'Notices'

export const coordinationScope = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId | undefined,
): CoordinationScope | undefined => {
  const inputs = (runId === undefined ? [] : runInputs(events, runId)).filter(
    (input, index) => index === 0 || !plainContinue(input),
  )

  if (inputs.length === 0) {
    return undefined
  }

  if (inputs.every(grantsCoordination)) {
    return 'Full'
  }

  return inputs.every((input) => grantsCoordination(input) || followsRequest(input))
    ? 'Notices'
    : undefined
}

export const runMayCoordinate = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) =>
  coordinationScope(events, runId) === 'Full'

export const savedAuthority = (
  events: ReadonlyArray<ThreadEvent>,
  runIds: ReadonlyArray<RunId | undefined>,
): Pick<Extract<ThreadEvent, { _tag: 'InputQueued' }>, 'mayCoordinate' | 'mayNotify'> => {
  const scopes = new Set(runIds.map((runId) => coordinationScope(events, runId)))

  if (scopes.size !== 1) {
    return {}
  }

  if (scopes.has('Full')) {
    return { mayCoordinate: true }
  }

  return scopes.has('Notices') ? { mayNotify: true } : {}
}

export const startedByUser = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  writtenByUser(runInputs(events, runId)[0])

export const unattendedRequests = (events: ReadonlyArray<ThreadEvent>, includeUserRuns = false) => {
  const last = events.findLastIndex(
    (event) =>
      event._tag === 'QuestionAnswered' ||
      (event._tag === 'InputAccepted' && writtenByUser(submittedInput(events, event.inputId))),
  )

  return events
    .slice(last + 1)
    .filter(
      (event) =>
        event._tag === 'ThreadRequested' &&
        (includeUserRuns || !startedByUser(events, event.runId)),
    ).length
}
