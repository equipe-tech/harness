import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Clock, Schedule, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { threadStatus } from '#components/ThreadStatus'

import { workingElapsed } from '../work-summary.ts'

const WorkingLineMessage = UiSchema.TaggedEnum({ UpdatedRunTime: { now: Schema.Number } })

const runTime = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('1 second')),
)

export const WorkingLine = Html.component({
  name: 'WorkingLine',
  props: Schema.Struct({
    activity: Schema.String,
    startedAt: ThreadDetail.fields.runStartedAt,
  }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: WorkingLineMessage,
}).make({
  init: () => ({ now: null }),
  update: { UpdatedRunTime: ($, { now }) => $.evolve({ now }) },
  subscriptions: () => [
    Subscription.make(
      'run-clock',
      Stream.map(runTime, (now) => WorkingLineMessage.UpdatedRunTime({ now })),
    ),
  ],
  view: (h, model) => {
    const elapsed = workingElapsed(h.props.startedAt, model.now)

    return h.p
      .class('working-line')
      .attr('role', 'status')
      .children(
        threadStatus(h, 'Running'),
        h.span.class('working-text').children(h.props.activity),
        elapsed !== undefined &&
          h.span.class('working-elapsed').attr('aria-hidden', 'true').children(elapsed),
      )
  },
})
