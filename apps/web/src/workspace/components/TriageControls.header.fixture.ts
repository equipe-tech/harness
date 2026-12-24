import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { threadTitleBar } from './ThreadTitleBar.ts'
import { triageControls } from './TriageControls.ts'

const thread: ThreadDetail = {
  id: ThreadId.make('header'),
  title: 'Update the release notes',
  project: '/work/site',
  projectName: 'Website',
  branch: 'feat/notes',
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: null,
  sequence: 1,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  meters: { context: 38, quota: { window: 300, observedAt: 1, resetsAt: 2, usedPercent: 62 } },
}

const badge = {
  id: thread.id,
  number: 305,
  state: 'Open',
  checks: 'Passing',
  attention: null,
  review: 'None',
  merge: 'Clean',
  failing: 0,
  running: 0,
  passed: 4,
  blocker: null,
  stale: false,
  others: 0,
} as const

const Message = UiSchema.TaggedEnum({ Pressed: {} })

const Fixture = Html.component({
  name: 'TriageHeaderFixture',
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: () => ({}),
  update: { Pressed: ({ model }) => model },
  view: (h) => {
    const pressed = Message.Pressed()

    return h.main.class('sheet').children(
      h.header.class('sheet-header').children(
        ...threadTitleBar(h, {
          title: thread.title,
          summary: thread,
          detail: thread,
          pullRequest: { badge, opened: pressed },
        }),
        triageControls(
          h,
          { thread, position: 1, total: 4, hold: null },
          { stepped: () => pressed, requested: () => pressed },
        ),
        h.div.class('thread-options').children('…'),
        h.button.class('toggle-workers button button-ghost button-icon'),
      ),
    )
  },
})

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(Fixture, {}, document.body)

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
