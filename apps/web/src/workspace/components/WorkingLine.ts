import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { workMark } from '#components/WorkMark'

import {
  Activity,
  awaitsThinking,
  changedActivity,
  readableTime,
  releasedActivity,
  settledThinking,
  startedActivity,
  SteadyActivity,
} from '../steady-activity.ts'
import { everySecond, workingElapsed } from '../work-summary.ts'
import { usageSummary } from './UsageMeter.ts'

const WorkingLineMessage = UiSchema.TaggedEnum({
  UpdatedRunTime: { now: Schema.Number },
  ChangedActivity: {},
  ElapsedReadableTime: {},
  KeptThinking: {},
})

const afterReadableTime = <M>(message: M) =>
  Stream.fromEffect(Effect.as(Effect.sleep(readableTime), message))

const shownBy = ({ mark, activity }: Activity): Activity => ({ mark, activity })

export const WorkingLine = Html.component({
  name: 'WorkingLine',
  props: Schema.Struct({
    ...Activity.fields,
    retryAt: Schema.NullOr(Schema.Number),
    startedAt: ThreadDetail.fields.runStartedAt,
    runUsage: ThreadDetail.fields.runUsage,
  }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number), steady: SteadyActivity }),
  message: WorkingLineMessage,
}).make({
  init: ({ props: { mark, activity } }) => ({
    now: null,
    steady: startedActivity({ mark, activity }),
  }),
  onPropsChange: () => WorkingLineMessage.ChangedActivity(),
  update: {
    UpdatedRunTime: ($, { now }) => $.evolve({ now }),
    ChangedActivity: ($) => $.evolve({ steady: changedActivity($.model.steady, shownBy($.props)) }),
    ElapsedReadableTime: ($) =>
      $.evolve({ steady: releasedActivity($.model.steady, shownBy($.props)) }),
    KeptThinking: ($) => $.evolve({ steady: settledThinking($.model.steady, shownBy($.props)) }),
  },
  subscriptions: ({ model: { steady }, props }) => [
    steady.held &&
      Subscription.make('readable-activity', steady.revision, () =>
        afterReadableTime(WorkingLineMessage.ElapsedReadableTime()),
      ),
    awaitsThinking(steady, props) &&
      Subscription.make('kept-thinking', afterReadableTime(WorkingLineMessage.KeptThinking())),
    Subscription.make(
      'run-clock',
      Stream.map(everySecond, (now) => WorkingLineMessage.UpdatedRunTime({ now })),
    ),
  ],
  view: (h, model) => {
    const { retryAt, startedAt, runUsage } = h.props
    const { mark, activity } = model.steady.shown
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
