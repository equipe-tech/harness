import type { ThreadId } from '@harness/contracts/ids'

import { sideParent } from './app-chat-thread.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { listedThread, selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'
import { coversCoordinator, parentOwned } from './workspace/worker-panel.ts'

const isAvailable = ($: AppUpdate, id: ThreadId) =>
  listedThread($.queries.workspace, id) !== undefined || sideParent($, id) !== undefined

const shownSource = ($: AppUpdate, from: ThreadId, id: ThreadId) => {
  const { workerPanel: panel, overlaidPanel } = $.model

  if (from === id) {
    return $.model
  }

  if (selectedId($.queries.workspace, $.model, $.props.selected) !== id) {
    return pickedThread($, AppMessage.PickedThread({ id }))
  }

  return coversCoordinator(panel, overlaidPanel)
    ? $.evolve({ workerPanel: { ...parentOwned(panel), open: false } })
    : $.model
}

const followed = AppDef.update('FollowedCitation', ($, { from, citation }) => {
  const missing = !isAvailable($, citation.thread)

  return $.combine(
    ($) =>
      $.evolve({
        citations: ({ count }) => ({
          count: count + 1,
          pending: { citation, from, missing, visit: count + 1 },
        }),
      }),
    ($) => (missing ? $.model : shownSource($, from, citation.thread)),
  )
})

export const citationUpdates = {
  FollowedCitation: followed,
  SettledCitation: AppDef.update('SettledCitation', ($, { visit }) =>
    $.model.citations.pending?.visit === visit
      ? $.evolve({ citations: ({ count }) => ({ count, pending: null }) })
      : $.model,
  ),
}
