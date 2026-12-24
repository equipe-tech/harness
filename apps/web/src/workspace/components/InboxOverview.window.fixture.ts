import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { inboxOverview } from './InboxOverview.ts'

const statusOf = (index: number) => {
  if (index < 120) {
    return 'Waiting'
  }

  return index < 180 ? 'Failed' : 'Done'
}

const queue = Array.from({ length: 240 }, (_, index): ThreadSummary => ({
  id: ThreadId.make(`entry-${index}`),
  title: `Task ${index}`,
  project: '/work',
  projectName: 'Work',
  provider: 'Codex',
  status: statusOf(index),
  lastActivityAt: index,
}))

const Message = UiSchema.TaggedEnum({ Picked: { id: ThreadId } })

const Fixture = Html.component({
  name: 'InboxOverviewFixture',
  model: Schema.Struct({ picked: Schema.NullOr(ThreadId) }),
  message: Message,
}).make({
  init: () => ({ picked: null }),
  update: { Picked: ($, { id }) => $.evolve({ picked: id }) },
  view: (h, { picked }) =>
    h.main
      .class('sheet inbox-sheet')
      .attr('data-picked', picked ?? undefined)
      .children(
        inboxOverview(
          h,
          { queue, previews: [], now: 300_000, badges: {} },
          { picked: (id) => Message.Picked({ id }), markSeen: undefined },
          [],
        ),
      ),
})

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(Fixture, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
