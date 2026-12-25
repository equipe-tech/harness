import type { RunId } from '@harness/contracts/ids'

import type { History } from './model-context-histories.ts'
import type { Implementation, ReferenceHelpers } from './model-context-implementation.ts'
import type { Inputs } from './model-context-inputs.ts'
import { makeSyntheticCells } from './model-context-synthetic-cells.ts'
import { writeCodeModeCells } from './model-context-synthetic-code-mode.ts'
import { writeCoordinatorWorkers } from './model-context-synthetic-coordinator.ts'
import { writeImageAttachments } from './model-context-synthetic-images.ts'
import { writeQueuedInputs } from './model-context-synthetic-queue.ts'
import { makeSyntheticThread } from './model-context-synthetic-thread.ts'
import type { SyntheticSetup } from './model-context-synthetic-thread.ts'
import { makeSyntheticWaits } from './model-context-synthetic-waits.ts'

const makeSyntheticScenario = (setup: SyntheticSetup) => {
  const thread = makeSyntheticThread(setup)
  const waits = makeSyntheticWaits(thread)
  const cells = makeSyntheticCells(thread)
  const scenario = { ...thread, ...waits, ...cells }

  const respond = (runId: RunId, opening?: Parameters<typeof scenario.open>[1]) => {
    const response = scenario.open(runId, opening)

    scenario.work(response)

    scenario.end(response)
  }

  const steps = (runId: RunId, count: number) => {
    for (let index = 0; index < count; index += 1) {
      respond(runId)
    }
  }

  const finish = (runId: RunId) => {
    const response = scenario.open(runId)

    scenario.say(response, thread.text.between(200, 900))

    scenario.end(response)

    return scenario.endRun(runId)
  }

  return { ...scenario, respond, steps, finish }
}

export type SyntheticScenario = ReturnType<typeof makeSyntheticScenario>

type Plan = Pick<SyntheticSetup, 'seed' | 'delegates' | 'model' | 'window'> & {
  readonly write: (scenario: SyntheticScenario) => void
}

const plans = new Map<string, Plan>([
  [
    'coordinator-workers',
    {
      seed: 11,
      delegates: true,
      model: 'gpt-6.3-astra',
      window: 24_000,
      write: writeCoordinatorWorkers,
    },
  ],
  [
    'queued-inputs',
    {
      seed: 23,
      delegates: false,
      model: 'claude-sonnet-5-5',
      window: 70_000,
      write: writeQueuedInputs,
    },
  ],
  [
    'code-mode-cells',
    { seed: 37, delegates: false, model: 'gpt-6.2-sol', window: 20_000, write: writeCodeModeCells },
  ],
  [
    'image-attachments',
    {
      seed: 53,
      delegates: false,
      model: 'gpt-6.3-astra',
      window: 24_000,
      write: writeImageAttachments,
    },
  ],
])

export const syntheticNames = [...plans.keys()]

const systemPrompt = [
  'You are a coding agent working in the billing repository of a payments company.',
  'Read the code before you change it. Keep changes small and run the focused tests after each change.',
  'Use exec to call tools from JavaScript. Use wait to collect a cell that is still running.',
  'Report what you changed, what you verified, and what remains open.',
].join('\n\n')

export const syntheticHistory = (
  name: string,
  reference: Implementation,
  helpers: ReferenceHelpers,
  inputs: Inputs,
): History => {
  const plan = plans.get(name)

  if (plan === undefined) {
    throw new Error(
      `Unknown synthetic history ${name}. Use all or one of ${syntheticNames.join(', ')}.`,
    )
  }

  const toolSet = inputs.toolSet('synthetic', plan.delegates)

  const scenario = makeSyntheticScenario({
    ...plan,
    name,
    reference,
    decodeEvent: inputs.decodeEvent,
    toolSet,
    systemPrompt,
    promptCharacters: helpers.promptCharacters({ systemPrompt, tools: toolSet.tools }),
  })

  plan.write(scenario)

  return scenario.history()
}
