import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Clock, Schedule, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { workMark, WorkMarkName } from '#components/WorkMark'

import { workingElapsed } from '../work-summary.ts'
import { usageSummary } from './UsageMeter.ts'

const WorkingLineMessage = UiSchema.TaggedEnum({ UpdatedRunTime: { now: Schema.Number } })

const runTime = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('1 second')),
)

export const WorkingLine = Html.component({
  name: 'WorkingLine',
  props: Schema.Struct({
    mark: WorkMarkName,
    activity: Schema.String,
    retryAt: Schema.NullOr(Schema.Number),
    startedAt: ThreadDetail.fields.runStartedAt,
    runUsage: ThreadDetail.fields.runUsage,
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
    const { mark, activity, retryAt, startedAt, runUsage } = h.props
    const elapsed = workingElapsed(startedAt, model.now)
    const waiting = retryAt !== null && (model.now === null || model.now < retryAt)

    return h.p
      .class('working-line')
      .attr('role', 'status')
      .children(
        h.span
          .class('working-activity')
          .children(
            workMark(h, waiting ? 'Retry' : mark, true),
            h.span.class('working-text').children(waiting ? 'Waiting to retry' : activity),
            elapsed !== undefined &&
              h.span.class('working-elapsed').attr('aria-hidden', 'true').children(elapsed),
          ),
        runUsage && usageSummary(h, runUsage),
      )
  },
})
