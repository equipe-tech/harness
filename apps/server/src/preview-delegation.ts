import { legacyQuestion } from '@harness/contracts/question'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import { record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

const coordinator = 'case-delegated'

const folders = ['cli', 'api', 'jobs', 'tax', 'pdf'] as const

type Folder = (typeof folders)[number]

const settings: Record<Folder, ThreadSettings> = {
  cli: { model: 'gpt-6-luna', thinking: 'low', speed: 'standard' },
  api: { model: 'gpt-6.2-sol', thinking: 'high', speed: 'fast' },
  jobs: { model: 'gpt-6.3-astra', thinking: 'xhigh', speed: 'standard' },
  tax: { model: 'gpt-6.2-sol', thinking: 'max', speed: 'ultrafast' },
  pdf: { model: 'gpt-6.1-terra', thinking: 'medium', speed: 'standard' },
}

const lanes: Record<Folder, string> = {
  cli: 'CLI output',
  api: 'Invoice API',
  jobs: 'Nightly jobs',
  tax: 'Tax rates',
  pdf: 'PDF totals',
}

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
  detail: { ...settings[folder], ...detail },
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
    .cell()
    .nested('board', {
      title: 'Money rounding',
      summary:
        'Five workers audit one package each. Their call sites go into one table, then one helper replaces them all.',
      lanes: [
        { title: 'Find the packages', state: 'done' },
        ...folders.map((folder) => ({ title: lanes[folder], after: ['Find the packages'] })),
        { title: 'Merge the findings', after: folders.map((folder) => lanes[folder]) },
        { title: 'Pick the default', state: 'needs_user' },
        { title: 'Replace the helpers' },
      ],
    })
    .endCell()
    .finish()

  for (const folder of folders) {
    delegated.delegate(auditTask(folder), `${coordinator}-${folder}`, {
      settings: settings[folder],
      lane: lanes[folder],
      ...(folder === 'pdf' && { role: { name: 'readonly', readOnly: true } }),
    })
  }

  const running = (folder: Folder, cmd: string, seconds: number) => {
    const worker = audit(folder, startedAt).after(seconds).cell().nested('exec_command', { cmd })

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
    .ask([legacyQuestion(pdfQuestion, [])])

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
    running('api', 'bun test src/api/invoices.test.ts', 36),
    running('jobs', 'rg -n toFixed src/jobs', 37),
    running('tax', 'bun run typecheck', 40),
    workerCase('pdf', 'Waiting', waiting, waiting.waiting()),
  ]
}
