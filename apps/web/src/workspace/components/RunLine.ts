import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { threadStatus } from '#components/ThreadStatus'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { retryWait, runActivity, runActivityMark } from '../run-activity.ts'
import { outdatedStatus } from '../thread-row-detail.ts'
import { isRunning, waitText } from '../thread-summary.ts'
import { WorkingLine } from './WorkingLine.ts'

export const runLine = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  display: WorkDisplay,
  outdated: boolean,
) => {
  if (thread.status !== 'Running') {
    return undefined
  }

  if (outdated) {
    return h.p
      .key('outdated-run')
      .class('working-line')
      .children(
        h.span
          .class('working-activity')
          .children(threadStatus(h, 'Running'), outdatedStatus(thread)),
      )
  }

  return WorkingLine(h, {
    key: `working-${thread.id}`,
    props: {
      mark: runActivityMark(thread),
      activity: waitText(thread) ?? runActivity(thread),
      retryAt: isRunning(thread) ? retryWait(thread) : null,
      startedAt: isRunning(thread) ? thread.runStartedAt : null,
      ...(display !== 'Zen' && thread.runUsage && { runUsage: thread.runUsage }),
    },
  })
}
