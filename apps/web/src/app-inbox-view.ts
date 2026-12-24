import type { ThreadAlertPreview, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'

import { sidebarToggles } from './app-sheet-header.ts'
import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { bulkPending, inboxReadPlan } from './workspace/bulk-threads.ts'
import { inboxOverview } from './workspace/components/InboxOverview.ts'
import { triageControls } from './workspace/components/TriageControls.ts'
import { attentionTarget } from './workspace/sidebar-order.ts'

export type Triage = {
  readonly controls: View.Content<typeof AppMessage.Type> | undefined
  readonly next: string | undefined
}

export const noTriage: Triage = { controls: undefined, next: undefined }

export const inboxSheet = (
  h: H,
  workspace: Workspace,
  queue: ReadonlyArray<ThreadSummary>,
  previews: ReadonlyArray<ThreadAlertPreview>,
  state: AppModel,
) => {
  const plan = bulkPending(state.bulkThreads) ? undefined : inboxReadPlan(workspace, state)

  return h.main.class('sheet inbox-sheet').children(
    inboxOverview(
      h,
      { queue, previews, now: state.sidebarNow, badges: state.pullRequestBadges },
      {
        picked: (id) => AppMessage.PickedInboxThread({ id }),
        markSeen: plan && AppMessage.RequestedBulkThreads({ plan }),
      },
      sidebarToggles(h, state),
    ),
  )
}

export const triage = (h: H, queue: ReadonlyArray<ThreadSummary>, state: AppModel): Triage => {
  const position = queue.findIndex(({ id }) => id === state.selected)
  const thread = queue[position]

  if (thread === undefined || state.view !== 'Inbox') {
    return noTriage
  }

  const next = attentionTarget(queue, thread.id, 'Next')

  return {
    next: queue.find(({ id }) => id === next)?.title,
    controls: triageControls(
      h,
      {
        thread,
        position: position + 1,
        total: queue.length,
        busy: state.lifecycleBatch?.phase === 'Pending',
      },
      {
        stepped: (step) => AppMessage.SteppedAttention({ step }),
        requested: (action) => AppMessage.RequestedLifecycle({ ids: [thread.id], action }),
      },
    ),
  }
}
