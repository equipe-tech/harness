import type { InputId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Schema, Struct } from 'effect'

type Update = Extract<ThreadEvent, { _tag: 'ThreadRequestProgress' | 'ThreadRequestClosed' }>

const terminal = Schema.is(ThreadEventData.cases.ThreadRequestClosed.fields.status)

type Request = Extract<TimelineEntry, { _tag: 'ThreadRequest' }>

const updated = (entry: Request, latest: Update): Request => {
  const waitingFor = latest._tag === 'ThreadRequestProgress' ? latest.waitingFor : undefined
  const reason = latest._tag === 'ThreadRequestClosed' ? latest.reason : undefined

  if (latest.status === entry.status && waitingFor === entry.waitingFor) {
    return entry
  }

  return {
    ...Struct.omit(entry, ['waitingFor']),
    status: latest.status,
    ...(reason && { reason }),
    ...(waitingFor && { waitingFor }),
  }
}

export const timelineRequests = () => {
  const updates = new Map<InputId, Update>()

  const update = (event: Update) => {
    if (!terminal(updates.get(event.request)?.status)) {
      updates.set(event.request, event)
    }
  }

  const apply = (entry: TimelineEntry): TimelineEntry => {
    if (entry._tag !== 'ThreadRequest' || terminal(entry.status)) {
      return entry
    }

    const latest = updates.get(entry.request)

    return latest === undefined ? entry : updated(entry, latest)
  }

  const project = (entries: ReadonlyArray<TimelineEntry>) =>
    updates.size === 0 ? entries : entries.map(apply)

  return { update, project }
}
