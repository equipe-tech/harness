import { InputId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { queuedMessageList } from './workspace/components/QueuedMessages.ts'
import type { QueueActions } from './workspace/components/QueuedMessages.ts'
import { editBlock } from './workspace/queue-edit.ts'
import { pendingQueued, queuedMessages, queuesInput } from './workspace/queued-messages.ts'
import { idleStop, stopBlocksRun } from './workspace/run-stop-state.ts'
import { blankDraft, pendingMessage } from './workspace/thread-draft.ts'
import { keepsRunOpen } from './workspace/thread-summary.ts'

const sendHint = (thread: ThreadDetail, stopping: boolean) => {
  if (queuesInput(thread)) {
    return stopping ? undefined : 'Interrupt the agent with this message'
  }

  return thread.queueHeld !== undefined && !keepsRunOpen(thread)
    ? 'Start the agent with this message'
    : undefined
}

const actionsFor = ({ id }: ThreadDetail): QueueActions<typeof AppMessage.Type> => ({
  changed: (item, change) => () =>
    AppMessage.RequestedQueueChange({
      id,
      item,
      inputId: InputId.make(crypto.randomUUID()),
      change,
    }),
  edited: (item) => AppMessage.RequestedQueueEdit({ id, item }),
  cancelled: AppMessage.CancelledQueueEdit({ id }),
  toggled: AppMessage.ToggledQueue({ id }),
})

export const queuedControl = (
  h: H,
  thread: ThreadDetail,
  { drafts, queues, stops }: AppModel,
  workers: ReadonlyArray<ThreadSummary>,
  live: boolean,
) => {
  const { id } = thread
  const draft = drafts[id] ?? blankDraft
  const edit = queues.edits[id]
  const stopping = stopBlocksRun(stops[id] ?? idleStop, thread.runId)

  return queuedMessageList(h, {
    thread: id,
    messages: queuedMessages(thread.timeline),
    workers,
    pending: pendingQueued(draft) ? pendingMessage(draft, thread)?.text : undefined,
    held: thread.queueHeld === true,
    live,
    busy: queues.busy[id] !== undefined,
    saving: edit !== undefined && draft.sending,
    editing: edit?.item,
    editBlock: editBlock(draft, thread.pendingQuestion !== undefined, edit !== undefined),
    sends: sendHint(thread, stopping),
    expanded: queues.expanded.includes(id),
    actions: actionsFor(thread),
  })
}
