import type { InputId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

type Update = Extract<ThreadEvent, { _tag: 'ThreadRequestProgress' | 'ThreadRequestClosed' }>

const terminal = Schema.is(ThreadEventData.cases.ThreadRequestClosed.fields.status)

export const timelineRequests = () => {
  const statuses = new Map<InputId, Update['status']>()

  const update = ({ request, status }: Update) => {
    if (!terminal(statuses.get(request))) {
      statuses.set(request, status)
    }
  }

  const apply = (entry: TimelineEntry): TimelineEntry => {
    if (entry._tag !== 'ThreadRequest' || terminal(entry.status)) {
      return entry
    }

    const status = statuses.get(entry.request)

    return status && status !== entry.status ? { ...entry, status } : entry
  }

  const project = (entries: ReadonlyArray<TimelineEntry>) =>
    statuses.size === 0 ? entries : entries.map(apply)

  return { update, project }
}
