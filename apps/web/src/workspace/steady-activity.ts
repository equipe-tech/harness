import { Schema } from 'effect'

import { WorkMarkName } from '#components/WorkMark'

export const Activity = Schema.Struct({ mark: WorkMarkName, activity: Schema.String })

export type Activity = typeof Activity.Type

export const SteadyActivity = Schema.Struct({
  shown: Activity,
  held: Schema.Boolean,
  revision: Schema.Natural,
})

type SteadyActivity = typeof SteadyActivity.Type

export const readableTime = '1 second'

export const startedActivity = (shown: Activity): SteadyActivity => ({
  shown,
  held: true,
  revision: 0,
})

export const awaitsThinking = ({ shown }: SteadyActivity, current: Activity) =>
  current.mark === 'Thinking' && shown.mark !== 'Thinking'

export const shownNext = ({ revision }: SteadyActivity, shown: Activity): SteadyActivity => ({
  shown,
  held: true,
  revision: revision + 1,
})

export const changedActivity = (steady: SteadyActivity, current: Activity): SteadyActivity => {
  if (steady.shown.mark === current.mark) {
    return { ...steady, shown: current }
  }

  return steady.held || awaitsThinking(steady, current) ? steady : shownNext(steady, current)
}

export const releasedActivity = (steady: SteadyActivity, current: Activity): SteadyActivity =>
  changedActivity({ ...steady, held: false }, current)

export const settledThinking = (steady: SteadyActivity, current: Activity): SteadyActivity =>
  awaitsThinking(steady, current) ? shownNext(steady, current) : steady
