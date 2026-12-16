import type { ProviderError } from '@harness/agent-loop/model-provider'
import { ResponseReasonCode } from '@harness/contracts/thread-event'
import type { ResponseOutcome } from '@harness/contracts/thread-event'
import { Effect, Option, Schema } from 'effect'

import { ErrorBody, responsesFailure } from './responses-errors.ts'

export const isTerminalType = Schema.is(
  Schema.Literals([
    'response.completed',
    'response.done',
    'response.incomplete',
    'response.cancelled',
    'response.interrupted',
    'response.failed',
  ]),
)

const IncompleteReason = Schema.optionalKey(ResponseReasonCode).pipe(
  Schema.catchDecoding(() => Effect.succeed(Option.none())),
)

export const Terminal = Schema.Struct({
  response: Schema.Struct({
    status: Schema.optionalKey(
      Schema.Literals(['completed', 'incomplete', 'failed', 'cancelled', 'interrupted']),
    ),
    end_turn: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    incomplete_details: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ reason: IncompleteReason })),
    ),
    error: Schema.optionalKey(Schema.NullOr(ErrorBody.fields.error)),
    usage: Schema.optionalKey(Schema.Unknown),
  }),
})

const refusalCodes = new Set([
  'refusal',
  'content_filter',
  'content_policy_violation',
  'misalignment_policy_violation',
  'cyber_policy',
  'bio_policy',
])

const deadlines = new Set(['reasoning_deadline_exceeded', 'deadline_exceeded', 'deadline_expired'])

const explicitOutcome = (code: string | null | undefined): ResponseOutcome | undefined => {
  switch (code) {
    case 'max_output_tokens':
      return { _tag: 'OutputLimit' }
    case 'stop_sequence':
      return { _tag: 'StopSequence' }
    case 'cancelled':
    case 'interrupted':
      return { _tag: 'Interrupted' }
    default:
      if (!code) {
        return undefined
      }

      if (deadlines.has(code)) {
        return { _tag: 'DeadlineExpired' }
      }

      return refusalCodes.has(code) ? { _tag: 'Refusal' } : undefined
  }
}

export const errorOutcome = (
  ...codes: ReadonlyArray<string | null | undefined>
): ResponseOutcome | undefined =>
  codes.map(explicitOutcome).find((outcome) => outcome !== undefined)

export interface ResponseProgress {
  progress: 'Empty' | 'Output' | 'ToolCall'
  refused: boolean
}

const terminalFailure = (
  type: string,
  { status, error }: typeof Terminal.Type.response,
): ResponseOutcome | ProviderError | undefined => {
  if (
    type === 'response.cancelled' ||
    type === 'response.interrupted' ||
    status === 'cancelled' ||
    status === 'interrupted'
  ) {
    return { _tag: 'Interrupted' }
  }

  if (status === 'failed' || type === 'response.failed') {
    const code = error?.code
    const category = error?.type

    return errorOutcome(code, category) ?? responsesFailure(undefined, code, category)
  }
}

const isIncomplete = (
  type: string,
  { status, incomplete_details }: typeof Terminal.Type.response,
) => type === 'response.incomplete' || status === 'incomplete' || Boolean(incomplete_details)

export const responseOutcome = (
  type: string,
  response: typeof Terminal.Type.response,
  { progress, refused }: ResponseProgress,
): ResponseOutcome | ProviderError => {
  const reason = response.incomplete_details?.reason
  const outcome = terminalFailure(type, response) ?? explicitOutcome(reason)

  if (outcome) {
    return outcome
  }

  if (refused) {
    return { _tag: 'Refusal' }
  }

  if (isIncomplete(type, response)) {
    return reason ? { _tag: 'Unknown', reason } : { _tag: 'Unknown' }
  }

  if (progress === 'ToolCall') {
    return { _tag: 'ToolUse' }
  }

  return response.end_turn === false ? { _tag: 'Unfinished' } : { _tag: 'Completed' }
}
