import type {
  BackgroundCommand,
  CommandLog,
  CommandSummary,
} from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Schedule, Stream } from 'effect'

import { commandSummary } from './background-watch.ts'
import type { backgroundWatch } from './background-watch.ts'
import { record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

type Sample = {
  readonly command: BackgroundCommand
  readonly pullRequest?: CommandSummary['pullRequest']
  readonly log: CommandLog
}

type CommandCase = PreviewCase & {
  readonly samples: Stream.Stream<ReadonlyArray<Sample>>
}

const sample = (
  fields: Omit<BackgroundCommand, 'lastLine'>,
  lines: ReadonlyArray<string>,
  truncated = false,
): Sample => ({
  command: { ...fields, lastLine: lines.at(-1) ?? '' },
  log: {
    output: lines.join('\n'),
    truncated,
    command: fields.command,
    ...(fields.diagnostic !== undefined && { diagnostic: fields.diagnostic }),
  },
})

const checks = (now: number) => [
  sample(
    {
      id: 3201,
      name: 'Type check',
      command: 'bun run check',
      completion: 'notify',
      status: 'completed',
      startedAt: now - 240_000,
      finishedAt: now - 231_000,
      exitCode: 0,
    },
    ['$ bun check --project apps/web/tsconfig.json', 'Checked 336 files. No type errors.'],
  ),
  sample(
    {
      id: 3202,
      name: 'Invoice tests',
      command: 'bun test ./src/billing',
      completion: 'resume',
      status: 'error',
      startedAt: now - 240_000,
      finishedAt: now - 208_000,
      exitCode: 1,
    },
    [
      'src/billing/invoices.test.ts',
      '(pass) handles a zero tax rate',
      '(fail) rounds the total after adding tax',
      'Expected: 1000',
      'Received: 1001',
      '    at src/billing/invoices.test.ts:42:16',
      '128 pass, 1 fail',
    ],
  ),
  sample(
    {
      id: 3203,
      name: 'Browser tests',
      command: 'bun run test:browser',
      completion: 'notify',
      status: 'error',
      startedAt: now - 240_000,
      finishedAt: now - 180_000,
      exitCode: 137,
      diagnostic: 'Timed out after 60 seconds.',
    },
    ['Starting Chromium…', 'Waiting for http://localhost:5173/health'],
  ),
  sample(
    {
      id: 3204,
      name: 'Old watcher',
      command: 'bun test --watch',
      completion: 'silent',
      status: 'stopped',
      startedAt: now - 482_000,
      finishedAt: now - 252_000,
      exitCode: 137,
    },
    ['42 pass, 0 fail', 'Watching for changes…'],
  ),
]

const snapshots = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('3 seconds')),
)

const serverLog = (seconds: number) => [
  'Vite ready in 326 ms',
  'Local: http://localhost:5173/',
  ...Array.from(
    { length: 8 },
    (_, index) =>
      `[request ${seconds + index}] GET /api/invoices/${201 + index} 200 ${6 + index}ms`,
  ),
]

export const previewBackground = (now: number) => {
  const server = (at: number) =>
    sample(
      {
        id: 4011,
        name: 'Development server',
        command: 'bun run dev',
        completion: 'silent',
        status: 'running',
        startedAt: now - 192_000,
      },
      serverLog(120 + Math.floor((at - now) / 3000)),
    )

  const running = sample(
    {
      id: 4012,
      name: 'Integration tests',
      command: [
        'set -euo pipefail',
        'docker compose up --wait database',
        'bun run migrate --database invoices_test',
        'bun test ./tests/integration --timeout 60000 --bail 5',
        'docker compose down',
      ].join('\n'),
      completion: 'resume',
      status: 'running',
      startedAt: now - 68_000,
    },
    [
      ...Array.from({ length: 32 }, (_, index) => `(pass) imports invoice batch ${93 + index}`),
      'Running 125 of 240 · payment reconciliation',
    ],
    true,
  )

  const tests = { ...running, log: { ...running.log, lastOutputAt: now - 45_000 } }

  const stopping = sample(
    {
      id: 4013,
      name: 'Asset watcher',
      command: 'bun run assets --watch',
      completion: 'notify',
      status: 'stopping',
      startedAt: now - 91_000,
    },
    ['Watching public/assets', 'Closing file watchers…'],
  )

  const quiet = sample(
    {
      id: 4014,
      name: 'Database migration dry run',
      command: 'bun run migrate --dry-run',
      completion: 'resume',
      status: 'running',
      startedAt: now - 15_000,
    },
    [],
  )

  const history = checks(now)

  const audit = 'Trace the rounding error in the invoice export.'

  const reviewer = record('review-export', now - 42_000)
    .input(audit)
    .after(4)
    .call('read', { path: 'src/billing/export.ts' })
    .finish()
    .after(5)
    .call('search', { pattern: 'roundInvoiceTotal' })

  const mixed = record('commands', now - 490_000)
    .input('Start the development server, check the invoices and run the integration suite.')
    .after(8)
    .cell()
    .nested('background_command', { action: 'start', command: 'bun run dev' })
    .endCell()
    .finish()
    .say('The server is running. I’ll check the invoice totals while the integration tests run.')
    .end()

  const finished = record('history', now - 270_000)
    .input('Check the billing changes and report any failures.')
    .after(30)
    .say('I started the type check, invoice tests and browser tests.')
    .end()

  for (const { command } of history) {
    mixed.backgroundExit(command)

    finished.backgroundExit(command)
  }

  mixed
    .after(439)
    .input('Have a worker trace the export path too.')
    .delegate(audit, 'review-export')

  finished
    .after(60)
    .backgroundResume()
    .after(4)
    .say(
      'The type check passed. One invoice total is a cent too high, and the browser tests timed out waiting for the server.',
    )
    .end()

  const question = record('migration', now - 19_000)
    .input('Check the migration plan before changing the stored invoices.')
    .after(4)
    .ask([
      legacyQuestion('Should I include paid invoices in the backfill?', [
        'Include paid invoices',
        'Skip paid invoices',
      ]),
    ])

  const release = {
    id: 4015,
    name: 'Release 2.4 in production',
    completion: 'resume',
    status: 'running',
    startedAt: now - 754_000,
    watch: true,
  } as const

  const releaseCheck = 'curl -fs https://example.com/version | grep -qx 2.4.0'

  const watched = sample({ ...release, command: releaseCheck }, [
    `Last check ${new Date(now - 34_000).toISOString()}: exit 1`,
  ])

  const releasing = record('release', now - 760_000)
    .input('Release 2.4 and check the invoice page once it is live.')
    .after(5)
    .say('The release is on its way. I will check the invoice page when production reports 2.4.')
    .end()

  const review = {
    id: 4016,
    name: '#215 checks',
    completion: 'resume',
    status: 'running',
    startedAt: now - 312_000,
    watch: true,
  } as const

  const reviewed: Sample = {
    command: { ...review, command: review.name, lastLine: '' },
    log: {
      output: ['equipe-tech/harness#215', 'Commit: 9c41e07', 'Status: checks running'].join('\n'),
      truncated: false,
    },
    pullRequest: { owner: 'equipe-tech', name: 'harness', number: 215 },
  }

  const checking = record('checks', now - 330_000)
    .input('Push the backfill and tell me when the checks finish.')
    .after(5)
    .say('The backfill is pushed. I will continue when the checks finish.')
    .end()

  const project = 'background-commands'

  const cases: ReadonlyArray<CommandCase> = [
    {
      project,
      id: 'background-commands',
      title: 'All command states',
      status: 'Running',
      samples: snapshots.pipe(Stream.map((at) => [server(at), tests, stopping, ...history])),
      events: mixed.events,
      detail: { runId: mixed.runId, runStartedAt: now - 42_000 },
    },
    {
      project,
      id: 'review-export',
      title: audit,
      status: 'Running',
      coordinator: 'background-commands',
      events: reviewer.events,
      detail: { runId: reviewer.runId, runStartedAt: now - 42_000 },
      samples: Stream.make([]),
    },
    {
      project,
      id: 'background-server',
      title: 'Live server logs',
      status: 'Idle',
      samples: snapshots.pipe(Stream.map((at) => [server(at)])),
      events: record('server', now - 194_000)
        .input('Start the app locally.')
        .after(2)
        .say('The development server is running at `http://localhost:5173`.')
        .end().events,
    },
    {
      project,
      id: 'background-question',
      title: 'Waiting with a question',
      status: 'Waiting',
      samples: Stream.make([quiet]),
      events: question.events,
      detail: question.waiting(),
    },
    {
      project,
      id: 'background-release',
      title: 'Waiting for a release',
      status: 'Running',
      samples: Stream.make([watched]),
      events: releasing.events,
      detail: { waitingFor: [release.name] },
    },
    {
      project,
      id: 'background-pull-request',
      title: 'Waiting for a pull request',
      status: 'Running',
      samples: Stream.make([reviewed]),
      events: checking.events,
      detail: { waitingFor: [review.name] },
    },
    {
      project,
      id: 'background-history',
      title: 'History and automatic resume',
      status: 'Done',
      samples: Stream.make(history),
      events: finished.events,
    },
  ]

  const samples = (id: ThreadId): Stream.Stream<ReadonlyArray<Sample>> =>
    cases.find((entry) => entry.id === id)?.samples ?? Stream.make([])

  const background: ReturnType<typeof backgroundWatch> = {
    WatchBackgroundCommands: ({ id }) =>
      samples(id).pipe(
        Stream.map((entries) =>
          entries.map(({ command, pullRequest }) => ({
            ...commandSummary(command),
            ...(pullRequest && { pullRequest }),
          })),
        ),
        Stream.changes,
      ),
    WatchRunningCommands: () => Stream.make([]),
    WatchBackgroundLog: ({ id, commandId }) =>
      samples(id).pipe(
        Stream.flatMap((entries) => {
          const entry = entries.find(({ command }) => command.id === commandId)

          return entry
            ? Stream.make(entry.log)
            : Stream.fail(new WorkspaceError({ reason: 'NotFound' }))
        }),
        Stream.changes,
      ),
  }

  return { cases, background }
}
