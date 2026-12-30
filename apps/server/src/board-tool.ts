import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { laneKey } from '@harness/contracts/lane-title'
import { BoardPlan } from '@harness/contracts/thread-board'
import { Effect, Schema } from 'effect'

export const boardToolName = 'board'

const planProblem = ({ lanes }: BoardPlan) => {
  const earlier = new Set<string>()

  for (const { title, after = [] } of lanes) {
    const missing = after.find((name) => !earlier.has(laneKey(name)))

    if (earlier.has(laneKey(title))) {
      return `Two lanes have the title "${title}". Give each lane its own title.`
    }

    if (missing !== undefined) {
      return `"${title}" waits for "${missing}", which is not an earlier lane. List it first, or remove it from after.`
    }

    earlier.add(laneKey(title))
  }

  return undefined
}

export const boardTool = defineTool({
  name: boardToolName,
  description:
    'Lay out the work of this thread on the board that the user follows beside the chat. Use it when the work splits into two or more lanes. Each call replaces the whole board, so send every lane again when one starts or finishes without a worker, or when the plan changes. To tie a worker to its lane, pass the lane title as lane in delegate. The board then shows its progress, so do not update the board only for that. Coordinator only.',
  inputSchema: BoardPlan,
  outputSchema: Schema.String,
  lockMode: 'none',
  run: (plan) => {
    const problem = planProblem(plan)

    return problem === undefined
      ? Effect.succeed('The board shows this plan.')
      : Effect.fail(new ToolFailure({ message: problem }))
  },
})
