import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import { quotaPaused } from './quota-pause.ts'
import { latestTurn } from './turns.ts'

type RunStopped = Extract<TimelineEntry, { _tag: 'RunStopped' }>

const causes: Record<RunStopped['cause'], string> = {
  Cancelled: 'Run cancelled.',
  Paused: 'Run paused.',
  Failed: 'Run failed.',
}

export const runStopReasons: Record<NonNullable<RunStopped['reason']>, string> = {
  TransportFailed: 'The connection to the provider failed.',
  ProviderFailed: 'The provider reported an error.',
  RateLimited: 'The provider rate limit was reached.',
  StreamFailed: 'The response stream failed.',
  MissingResponseEnd: 'The response ended early.',
  InactivityTimeout: 'The provider stopped responding.',
  AccountCheckFailed: 'Could not confirm the signed-in account.',
  DuplicateToolCall: 'The provider repeated a tool call.',
  ProviderUnavailable: 'The provider is unavailable.',
  SignedOut: 'The provider account is signed out.',
  BillingRestricted: 'The provider account has a billing restriction.',
  AccountChanged: 'The provider account changed during the run.',
  UsageLimitReached: 'The provider usage limit was reached.',
  OutputLimitReached: 'The model reached its output limit.',
  InvalidRequest: 'The provider rejected the request.',
  ContextOverflow: 'The thread no longer fits the model context.',
  InvalidResponse: 'The provider sent an invalid response.',
  AttachmentMissing: 'An attachment could not be read.',
  ImageRejected: 'The provider rejected an image.',
  ThreadBusy: 'Another run already uses this thread.',
  ThreadStoreFailed: 'Harness could not save the thread history.',
}

export const runStopText = ({ cause, reason, teamLimit }: RunStopped) => {
  if (teamLimit !== undefined) {
    return `${causes[cause]} The plan reached the team limit of ${teamLimit}%.`
  }

  return reason === undefined ? causes[cause] : `${causes[cause]} ${runStopReasons[reason]}`
}

type StoppedThread = Pick<
  ThreadDetail,
  | 'status'
  | 'stopSequence'
  | 'failure'
  | 'timeline'
  | 'quotaResume'
  | 'archivedAt'
  | 'coordinator'
  | 'sideChat'
>

const latestStop = Function.memoize((timeline: ThreadDetail['timeline']) => ({
  stop: timeline.findLast((entry) => entry._tag === 'RunStopped'),
  turn: latestTurn(timeline),
}))

export const stoppedWithoutRun = ({
  timeline,
  stopSequence,
}: Pick<ThreadDetail, 'timeline' | 'stopSequence'>) =>
  stopSequence !== undefined &&
  timeline.some((entry) => entry._tag === 'ThreadStopped' && entry.sequence === stopSequence)

export const recordedStop = (thread: StoppedThread) => {
  const { stop, turn } = latestStop(thread.timeline)

  if (stop === undefined) {
    return undefined
  }

  const matches =
    stoppedWithoutRun(thread) ||
    (thread.stopSequence === undefined
      ? stop.sequence >= turn
      : stop.sequence === thread.stopSequence)

  return matches ? stop : undefined
}

export const unrecordedStopText = (thread: StoppedThread) => {
  if (thread.status !== 'Failed' || quotaPaused(thread) || recordedStop(thread)) {
    return undefined
  }

  return thread.failure?.reason === 'RunActivityUnavailable'
    ? 'Could not check whether the run is still active.'
    : 'The run stopped before it finished.'
}
