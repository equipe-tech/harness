import { Schema } from 'effect'

export const updatePlanToolName = 'update_plan'

export const PlanUpdate = Schema.Struct({
  explanation: Schema.optionalKey(Schema.String),
  plan: Schema.Array(
    Schema.Struct({
      step: Schema.String,
      status: Schema.Literals(['pending', 'in_progress', 'completed']),
    }),
  ).check(Schema.isMaxLength(100)),
})

export type PlanUpdate = typeof PlanUpdate.Type
