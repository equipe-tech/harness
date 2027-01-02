import type { ThreadAlertPreview, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'

import { sidebarToggles } from './app-sheet-header.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { inboxReadPlan } from './workspace/bulk-threads.ts'
import { environmentBanner } from './workspace/components/EnvironmentNotice.ts'
import { environmentQueues } from './workspace/components/EnvironmentQueues.ts'
import { inboxOverview } from './workspace/components/InboxOverview.ts'
import { triageControls } from './workspace/components/TriageControls.ts'
import { isDisconnected, otherAttention, outdatedMark } from './workspace/environments.ts'
import { lifecycleHold } from './workspace/lifecycle-actions.ts'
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
  const outdated = isDisconnected(state)
  const plan = outdated ? undefined : inboxReadPlan(workspace, state)

  const main = h.main.class('sheet inbox-sheet').attr('data-outdated', outdatedMark(outdated))

  return main.children(
    inboxOverview(
      h,
      {
        queue,
        previews,
        now: state.sidebarNow,
        badges: state.pullRequestBadges,
        arrived: state.arrival !== null,
      },
      {
        picked: (id) => AppMessage.PickedInboxThread({ id }),
        markSeen: plan && AppMessage.RequestedBulkThreads({ plan }),
      },
      sidebarToggles(h, state),
      environmentBanner(h, state, false, 'renew-inbox'),
      { waiting: otherAttention(state).waiting, sections: environmentQueues(h, state) },
    ),
  )
}

export const triage = (
  h: H,
  workspace: WorkspaceResult,
  queue: ReadonlyArray<ThreadSummary>,
  state: AppModel,
): Triage => {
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
        hold: lifecycleHold(workspace, state, [thread.id]),
      },
      {
        stepped: (step) => AppMessage.SteppedAttention({ step }),
        requested: (action) => AppMessage.RequestedLifecycle({ ids: [thread.id], action }),
      },
    ),
  }
}
