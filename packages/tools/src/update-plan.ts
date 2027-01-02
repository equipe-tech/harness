import { defineTool } from '@harness/agent-loop/tool-registry'
import { PlanUpdate, updatePlanToolName } from '@harness/contracts/plan-update'
import { Effect, Schema } from 'effect'

export const updatePlan = defineTool({
  name: updatePlanToolName,
  description:
    'Set the task list that the user sees beside this thread. Send the whole list each time, because it replaces the previous one. Write each step in a few words, keep one step in_progress, and mark a step completed as soon as it is done. An empty plan removes the list. At most 100 steps.',
  inputSchema: PlanUpdate,
  outputSchema: Schema.String,
  lockMode: 'none',
  readOnly: true,
  run: () => Effect.succeed('Plan updated'),
})
