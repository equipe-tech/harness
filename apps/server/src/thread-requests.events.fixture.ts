import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

export const ended = (runId: RunId): ThreadEventData => ({ _tag: 'RunEnded', runId })

export const peer = ThreadId.make('peer')

export const userStops = (runId: RunId) => ({ _tag: 'RunCancelled', runId }) as const

export const systemStops = (runId: RunId) => ({ ...userStops(runId), cause: 'BoardWait' }) as const

export const fails = (
  runId: RunId,
  reason: 'OutputLimitReached' | 'BillingRestricted' | 'AccountChanged' = 'OutputLimitReached',
): ThreadEventData => ({ _tag: 'RunEnded', runId, failure: { reason, message: 'Stopped.' } })

export const changesAccount = (runId: RunId): ReadonlyArray<ThreadEventData> => [
  { _tag: 'ProviderAccountChanged', runId },
  fails(runId, 'AccountChanged'),
]

export const peerCancels = (runId: RunId): ThreadEventData => ({
  ...userStops(runId),
  source: peer,
})

export const fromPeer = (
  inputId: InputId,
  runId: RunId,
  thread = peer,
): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId,
    text: 'Look at this.',
    origin: { thread, request: inputId, kind: 'Request' },
    delivery: 'FollowUp',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId, runId },
]

export const sent = (runId: RunId, target: ThreadId, request: string, notify = true) =>
  ({
    _tag: 'ThreadRequested',
    runId,
    toolCallId: ToolCallId.make('send-' + request),
    target,
    request: InputId.make(request),
    text: request,
    notify,
  }) as const

export const queuedOutcome = (
  target: ThreadId,
  request: string,
  text: string,
): Extract<ThreadEventData, { _tag: 'InputQueued' }> => ({
  _tag: 'InputQueued',
  inputId: InputId.make('outcome:' + request),
  text,
  origin: { thread: target, request: InputId.make(request), kind: 'Outcome' },
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
})

export const startedTests = (runId: RunId, sessionId: number, name = 'Tests'): ThreadEventData => ({
  _tag: 'CommandSessionOpened',
  runId,
  sessionId,
  background: {
    id: sessionId,
    name,
    command: 'true',
    completion: 'resume',
    status: 'running',
    startedAt: 1,
    lastLine: '',
  },
})

export const withdrawn = (request: InputId) =>
  ({ _tag: 'ThreadRequestClosed', request, status: 'cancelled' }) as const
