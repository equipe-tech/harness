import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { threadModelLabel } from '../model-menu.ts'
import { composerContext, contextLabel, threadContext } from './ComposerContext.ts'

const thread: ThreadDetail = {
  id: ThreadId.make('fit'),
  project: '/repos/serra-corretora',
  projectName: 'serra-corretora',
  title: 'Fit the context',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: 0,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'high',
  speed: 'standard',
  meters: { quota: { usedPercent: 61, window: 300, observedAt: 0, resetsAt: 0 } },
}

const Message = UiSchema.TaggedEnum({ SwitchedBranch: {} })

const {
  branch,
  detail,
  host = 'studio-macbook-air',
  projectName = thread.projectName,
} = document.body.dataset

const Fixture = Html.component({
  name: 'ComposerContextFitFixture',
  model: Schema.Struct({ branch: Schema.String }),
  message: Message,
}).make({
  init: () => ({ branch: branch ?? 'fix/responsive-data-line-wrapping' }),
  update: { SwitchedBranch: ($) => $.evolve({ branch: 'next' }) },
  view: (h, model) =>
    h.div.children(
      detail === undefined
        ? threadContext(
            h,
            { ...thread, host, projectName, branch: model.branch },
            threadModelLabel(h, thread),
          )
        : composerContext(h, {
            place: [
              h.span
                .class('context-fact')
                .children(...contextLabel(h, 'branch', model.branch, detail)),
            ],
            run: [threadModelLabel(h, thread)],
          }),
      h.button.attr('type', 'button').on('click', Message.SwitchedBranch()).children('Switch'),
    ),
})

BrowserHost.mountEffect(Fixture, {}, document.body).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.runFork,
)
