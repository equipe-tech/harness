import { updatePlanToolName } from '@harness/contracts/plan-update'
import type { PlanUpdate } from '@harness/contracts/plan-update'

import { exited, record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

const steps = [
  'Read how the API and the nightly job build invoices',
  'Move the rounding to the invoice total',
  'Cover the order from the report with a test',
  'Run the billing tests',
  'Write the release note',
]

const planAt = (done: number): PlanUpdate => ({
  plan: steps.map((step, index) => ({
    step,
    status: index < done ? 'completed' : index === done ? 'in_progress' : 'pending',
  })),
})

const planned = (name: string, startedAt: number) =>
  record(name, startedAt)
    .input('Invoices drift by a cent on multi-line orders. Round once, after tax.')
    .after(2)
    .say('I will trace where the total rounds, then fix and test it.')
    .cell()
    .nested(updatePlanToolName, planAt(0))
    .nested('search', { pattern: 'round(', path: 'src/billing' })
    .nested('read', { path: 'src/billing/invoices.ts' })
    .after(38)
    .nested(updatePlanToolName, planAt(1))
    .nested('read', { path: 'src/billing/tax.ts' })
    .after(64)
    .nested(updatePlanToolName, planAt(2))

export const previewTaskLists = (now: number): ReadonlyArray<PreviewCase> => {
  const working = planned('tasks-working', now - 110_000)

  const stopped = planned('tasks-stopped', now - 32 * 60_000).cancel()

  const finished = planned('tasks-finished', now - 45 * 60_000)
    .after(20)
    .nested('exec_command', { cmd: 'bun test ./src/billing' }, exited(0))
    .nested(updatePlanToolName, planAt(steps.length))
    .endCell()
    .finish()
    .say('The total now rounds once, after tax, and the billing tests pass.')
    .end()

  return [
    {
      id: 'case-tasks-working',
      title: 'Working through a task list',
      status: 'Running',
      events: working.events,
      detail: { runId: working.runId, runStartedAt: now - 110_000 },
    },
    {
      id: 'case-tasks-stopped',
      title: 'Stopped with open tasks',
      status: 'Idle',
      events: stopped.events,
    },
    {
      id: 'case-tasks-finished',
      title: 'Finished task list',
      status: 'Done',
      events: finished.events,
    },
  ]
}
