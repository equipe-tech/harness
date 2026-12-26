import type { InputId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

type Update = Extract<ThreadEvent, { _tag: 'ThreadRequestProgress' | 'ThreadRequestClosed' }>

const terminal = Schema.is(ThreadEventData.cases.ThreadRequestClosed.fields.status)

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

    if (latest === undefined || latest.status === entry.status) {
      return entry
    }

    return latest._tag === 'ThreadRequestClosed' && latest.reason !== undefined
      ? { ...entry, status: latest.status, reason: latest.reason }
      : { ...entry, status: latest.status }
  }

  const project = (entries: ReadonlyArray<TimelineEntry>) =>
    updates.size === 0 ? entries : entries.map(apply)

  return { update, project }
}
