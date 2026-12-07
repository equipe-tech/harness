import { ToolCallId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import { record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

const coordinator = 'case-delegated'

const folders = ['cli', 'api', 'jobs', 'tax', 'pdf'] as const

type Folder = (typeof folders)[number]

const auditTask = (folder: Folder) =>
  `Audit the rounding in src/${folder} and report each call site.`

const pdfQuestion =
  'src/pdf has two rounding helpers, roundHalfUp and roundBankers, and the totals use both. Which one is the intended default?'

const audit = (folder: Folder, startedAt: number) =>
  record(`delegated-${folder}`, startedAt)
    .input(auditTask(folder))
    .after(2)
    .call('search', { pattern: 'Math.round', path: `src/${folder}` })
    .after(1)
    .finish()

const workerCase = (
  folder: Folder,
  status: ThreadSummary['status'],
  worker: ReturnType<typeof record>,
  detail?: Partial<ThreadDetail>,
): PreviewCase => ({
  id: `${coordinator}-${folder}`,
  title: auditTask(folder),
  status,
  events: worker.events,
  coordinator,
  ...(detail && { detail }),
})

export const previewDelegation = (now: number): ReadonlyArray<PreviewCase> => {
  const startedAt = now - 90_000

  const delegated = record('delegated', now - 95_000)
    .input(
      'Audit money rounding in every package and report each call site. Split the work by package and run it in parallel.',
    )
    .after(3)
    .say(
      'I split the audit into five tasks, one per package. Each worker reports its call sites and I merge them into one table when they finish.',
    )
    .after(1)

  for (const folder of folders) {
    delegated.delegate(auditTask(folder), `${coordinator}-${folder}`)
  }

  const running = (folder: Folder, path: string, seconds: number) => {
    const worker = audit(folder, startedAt).after(seconds).call('read', { path })

    return workerCase(folder, 'Running', worker, { runId: worker.runId, runStartedAt: startedAt })
  }

  const done = audit('cli', startedAt)
    .call('read', { path: 'src/cli/format.ts' })
    .after(2)
    .finish()
    .after(4)
    .say('src/cli rounds once, in formatMoney, with Math.round on cents.')
    .end()

  const waiting = audit('pdf', startedAt)
    .call('read', { path: 'src/pdf/totals.ts' })
    .after(1)
    .finish()
    .call('read', { path: 'src/pdf/money.ts' })
    .after(1)
    .finish()
    .after(48)
    .ask(pdfQuestion, [])

  delegated.after(12).reply(`${coordinator}-cli`).after(42).reply(`${coordinator}-pdf`, pdfQuestion)

  return [
    {
      id: coordinator,
      title: 'Delegated tasks',
      status: 'Running',
      events: delegated.events,
      detail: { runId: delegated.runId, runStartedAt: now - 95_000 },
    },
    workerCase('cli', 'Done', done),
    running('api', 'src/api/invoices.ts', 36),
    running('jobs', 'src/jobs/nightly.ts', 37),
    running('tax', 'src/tax/rates.ts', 40),
    workerCase('pdf', 'Waiting', waiting, {
      runId: waiting.runId,
      pendingQuestion: {
        runId: waiting.runId,
        toolCallId: ToolCallId.make('ask'),
        question: pdfQuestion,
        options: [],
      },
    }),
  ]
}
