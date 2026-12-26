import { agentInputLabel } from '@harness/agent-loop/event-text'
import { requestFailureText } from '@harness/contracts/request-failure'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { threadRequestsHeader } from '@harness/contracts/workspace-rpc'
import type {
  ThreadDetail,
  ThreadFrame,
  ThreadOutput,
  TimelineEntry,
} from '@harness/contracts/workspace-rpc'

const requestEvents = new Set<ThreadEvent['_tag']>([
  'ThreadRequested',
  'ThreadRequestProgress',
  'ThreadNotificationSkipped',
  'ThreadRequestClosed',
])

const legacyEntry = (entry: TimelineEntry): TimelineEntry => {
  if (entry._tag === 'ThreadRequest') {
    const { sequence, request, target, text, sentAt, status, reason, waitingFor } = entry
    const thread = JSON.stringify(target)
    const id = JSON.stringify(request)
    const waits = waitingFor === undefined ? '' : `, waiting for ${waitingFor.join(', ')}`
    const state = status.replace('_', ' ') + waits
    const outcome = reason === undefined ? state : `${state} - ${requestFailureText(reason)}`

    return {
      _tag: 'Message',
      sequence,
      role: 'Assistant',
      text: `Request to thread ${thread} (request ${id}), ${outcome}:\n\n${text}`,
      sentAt,
    }
  }

  if (entry._tag !== 'Message' || entry.role !== 'Agent') {
    return entry
  }

  const { sequence, origin, text, queued, sentAt } = entry
  const label = origin ? agentInputLabel(origin) : 'Agent message, not user input'

  return {
    _tag: 'Message',
    sequence,
    role: 'Assistant',
    text: `${label}${queued ? ', queued' : ''}:\n\n${text}`,
    final: true,
    sentAt,
  }
}

export const acceptsThreadRequests = (headers: Readonly<Record<string, string | undefined>>) =>
  headers[threadRequestsHeader] === '1'

export const legacyDetail = (thread: ThreadDetail): ThreadDetail => ({
  ...thread,
  timeline: thread.timeline.map(legacyEntry),
})

export const legacyFrame = (frame: ThreadFrame): ThreadFrame => {
  switch (frame._tag) {
    case 'Detail':
      return { ...frame, thread: legacyDetail(frame.thread) }
    case 'Patch':
      return {
        ...frame,
        timeline: frame.timeline.map((edit) =>
          edit._tag === 'Entries' ? { ...edit, insert: edit.insert.map(legacyEntry) } : edit,
        ),
      }
    default:
      return frame
  }
}

export const legacyOutput = (output: ThreadOutput) =>
  output._tag !== 'EventAppended' ||
  !(
    requestEvents.has(output.event._tag) ||
    (output.event._tag === 'InputQueued' && output.event.origin)
  )
