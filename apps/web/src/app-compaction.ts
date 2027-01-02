import type { ThreadId } from '@harness/contracts/ids'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { startingThread } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { closedTrigger } from './workspace/composer-trigger.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { unsentSide } from './workspace/side-start.ts'
import { CompactThreadContext } from './workspace/thread-compaction.ts'
import type { Compaction } from './workspace/thread-compaction.ts'

const withCompaction = ($: AppUpdate, id: ThreadId, compaction: Compaction) =>
  $.evolve({ compactions: (compactions) => ({ ...compactions, [id]: compaction }) })

export const requestedCompaction = AppDef.update('RequestedCompaction', ($, { id }) =>
  startingThread($.queries, id) || $.model.compactions[id]?.sending
    ? $.model
    : withCompaction($, id, { sending: true, problem: null }).run(
        CompactThreadContext.make({ id }).pipe(
          Command.match({
            onSuccess: (receipt) => AppMessage.SettledCompaction({ id, receipt }),
            onFailure: ({ reason }) => AppMessage.FailedCompaction({ id, reason }),
          }),
        ),
      ),
)

export const typedCompaction = ({ model }: AppUpdate, id: ThreadId) => {
  const draft = model.drafts[id]

  return (
    draft !== undefined &&
    !draft.sending &&
    draft.images.length === 0 &&
    unsentSide(draft.side) === undefined &&
    draft.message.text.trim().toLowerCase() === '/compact'
  )
}

export const clearedCompaction = (id: ThreadId) =>
  AppDef.update(($) => {
    const draft = $.model.drafts[id]

    return draft === undefined
      ? $.model
      : $.evolve({
          drafts: (drafts) => ({
            ...drafts,
            [id]: { ...draft, message: emptyMessage, trigger: closedTrigger, recall: null },
          }),
        })
  })

export const compactionUpdates = {
  RequestedCompaction: requestedCompaction,
  SettledCompaction: AppDef.update('SettledCompaction', ($, { id, receipt }) =>
    withCompaction($, id, {
      sending: false,
      problem: receipt === 'WaitingForAnswer' ? receipt : null,
    }),
  ),
  FailedCompaction: AppDef.update('FailedCompaction', ($, { id, reason }) =>
    withCompaction($, id, { sending: false, problem: reason }),
  ),
}
