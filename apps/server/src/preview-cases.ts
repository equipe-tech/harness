import type { Question } from '@harness/contracts/question'
import type { RunFailure } from '@harness/contracts/thread-event'

import { previewReferences } from './preview-github-items.ts'
import { previewFile, previewImage } from './preview-images.ts'
import { exited, record, withPreviewUsage } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'
import { visualCases } from './preview-visuals.ts'

const request = 'Invoices drift by a cent on multi-line orders. Round once, after tax.'

const patch = [
  '*** Begin Patch',
  '*** Update File: src/billing/invoices.ts',
  '@@',
  '-  return lines.map(round).reduce(sum) + tax',
  '+  return round(lines.reduce(sum) + tax)',
  '*** Add File: src/billing/rounding.md',
  '+Round the invoice total once, after tax.',
  '*** End Patch',
].join('\n')

const plan =
  'The total rounds each line before it adds tax, so a three-line order can land a cent off. The API and the nightly job build invoices through different helpers. I will read both, move the rounding to the total, and cover the order from the report with a test. The backfill is a separate change, so I will leave the stored invoices alone for now.'

const roundingAnswer = [
  '### Invoices round once',
  '',
  'The total now rounds **once, after tax**. The change is in `src/billing/invoices.ts:42`, opened as [#214](https://github.com/equipe-tech/harness/pull/214) and built on `9c41e07`.',
  '',
  '| Order | Before | After |',
  '| --- | ---: | ---: |',
  '| A-2291 | $10.01 | $10.00 |',
  '| A-2304 | $24.99 | $25.00 |',
  '',
  '```ts',
  'export function invoiceTotal(lines: ReadonlyArray<Line>, tax: number) {',
  '  return round(lines.reduce(sum, 0) + tax)',
  '}',
  '```',
  '',
  '- The order from the report totals the same on the invoice and in the ledger',
  '- A single-line order still rounds the same way',
  '',
  '> Stored invoices keep the old totals.',
  '',
  '- [x] Round the total once',
  '- [ ] Backfill the stored invoices',
  '',
  '---',
  '',
  '*Next:* run `bun test ./src/billing --timeout 20000 --bail` before the backfill.',
].join('\n')

const backfillQuestions: ReadonlyArray<Question> = [
  {
    header: 'Rounding',
    question: 'Where should the invoice total round?',
    field: 'SingleChoice',
    options: [
      { label: 'After tax', description: 'Round the total once, after tax is added.' },
      { label: 'Per line', description: 'Keep rounding each line before the total.' },
    ],
  },
  {
    header: 'Coverage',
    question: 'Which orders should the test cover?',
    field: 'MultipleChoice',
    options: [
      { label: 'Three lines', description: 'The order from the report.' },
      { label: 'Single line', description: 'An order with one line and tax.' },
      { label: 'Zero tax', description: 'An order from a tax-exempt customer.' },
    ],
  },
  {
    header: 'Test name',
    question: 'What should the regression test be called?',
    field: 'ShortText',
    options: [],
  },
  {
    header: 'Notes',
    question: 'Anything else I should keep in mind for this fix?',
    field: 'LongText',
    options: [],
  },
]

const paidQuestion: ReadonlyArray<Question> = [
  {
    question: 'Should the backfill rewrite invoices that are already paid?',
    field: 'YesNo',
    options: [{ label: 'Yes' }, { label: 'No' }],
  },
]

const usageLimit: RunFailure = {
  reason: 'UsageLimitReached',
  message: 'The provider usage limit was reached.',
}

const signedOut: RunFailure = {
  reason: 'SignedOut',
  message: 'The provider account is signed out.',
}

const investigate = (name: string, startedAt: number) =>
  record(name, startedAt)
    .input(request)
    .after(2)
    .thought('The total rounds each line before it adds tax.')
    .after(1)
    .call('read', { path: 'src/billing/invoices.ts' })
    .after(1)
    .finish()
    .call('search', { pattern: 'roundInvoiceTotal' })
    .after(1)
    .finish()

const settled = (name: string, startedAt: number) =>
  investigate(name, startedAt)
    .call('apply_patch', { input: patch })
    .after(2)
    .finish()
    .call('exec_command', { cmd: 'bun test ./src/billing' })
    .after(9)
    .finish(exited(0))
    .after(3)

export const previewCases = (now: number): ReadonlyArray<PreviewCase> => {
  const minute = 60_000
  const awaiting = record('awaiting', now - 3000).input(request)

  const working = investigate('working', now - 83_000)
    .call('read', { path: 'src/billing/tax.ts' })
    .after(0.084)
    .finish()
    .call('read', { path: 'src/billing/rounding.ts' })
    .after(0.037)
    .finish()
    .call('files', { glob: 'src/billing/**/*.test.ts' })
    .after(1)
    .finish()
    .call('exec_command', { cmd: 'bun test ./src/billing' })
    .after(12)
    .finish(exited(1))
    .after(4)
    .thought(plan)
    .call('apply_patch', { input: patch })
    .after(2)
    .finish()
    .call('exec_command', { cmd: 'bun test ./src/billing' })

  const streaming = investigate('streaming', now - 41_000)
    .call('apply_patch', { input: patch })
    .after(2)
    .finish()

  const worked = settled('worked', now - 20 * minute)
    .say(roundingAnswer)
    .end()

  const references = settled('references', now - 25 * minute)
    .say(previewReferences)
    .end()

  const narrated = record('narrated', now - 30 * minute)
    .input(request)
    .after(2)
    .say('I will trace where the invoice total rounds, then fix the job.')
    .after(1)
    .call('search', { pattern: 'round(' })
    .after(2)
    .finish()
    .call('read', { path: 'src/billing/invoices.ts' })
    .after(1)
    .finish()
    .after(2)
    .say('The API rounds each line. I will move the rounding to the total.')
    .after(1)
    .call('apply_patch', { input: patch })
    .after(1)
    .finish()
    .after(3)
    .say('The total now rounds once, after tax.')
    .end()

  const narrating = record('narrating', now - 95_000)
    .input(request)
    .after(2)
    .say('I will trace where the invoice total rounds, then fix the job.')
    .call('search', { pattern: 'round(' })
    .after(2)
    .finish()
    .call('read', { path: 'src/billing/invoices.ts' })
    .after(1)
    .finish()
    .after(2)
    .say('The API rounds each line. I will move the rounding to the total.')
    .call('apply_patch', { input: patch })
    .after(1)
    .finish()
    .call('exec_command', { cmd: 'bun test ./src/billing' })
    .after(12)
    .finish(exited(1))
    .after(2)
    .say('One test still expects the old rounding. I will update it.')
    .call('read', { path: 'src/billing/invoices.test.ts' })
    .after(1)
    .finish()
    .call('exec_command', { cmd: 'bun test ./src/billing' })

  const codeMode = record('code-mode', now - 40 * minute)
    .input(request)
    .after(2)
    .cell()
    .nested('search', { pattern: 'roundInvoiceTotal' })
    .nested('read', { path: 'src/billing/invoices.ts' })
    .nested('exec_command', { cmd: 'bun test ./src/billing' }, exited(0))
    .endCell()
    .finish()
    .after(1)
    .call('exec', '')
    .after(1)
    .finish()
    .after(2)
    .say('The helper has one caller, and its tests pass.')
    .end()

  const retrying = investigate('retrying', now - 26_000)
    .after(4)
    .retry(1)
    .after(9)
    .retry(2, 30 * minute)

  const compacted = investigate('compacted', now - 50 * minute)
    .after(1)
    .compact()
    .call('exec_command', { cmd: 'bun test ./src/billing' })
    .after(6)
    .finish(exited(0))
    .instructions('src/billing/AGENTS.md')
    .after(2)
    .say('The billing tests pass.')
    .end()

  const failed = investigate('usage-limit', now - 55 * minute)
    .after(4)
    .end(usageLimit)

  const paused = investigate('paused', now - 58 * minute)
    .after(3)
    .pause(signedOut)

  const cancelled = investigate('cancelled', now - 62 * minute)
    .call('exec_command', { cmd: 'bun run test' })
    .after(15)
    .finish({ _tag: 'Cancelled' })
    .cancel()

  const question = investigate('question', now - 6 * minute)
    .after(2)
    .say('The total rounds each line before it adds tax. Before I patch it, I need four decisions.')
    .ask(backfillQuestions)

  const yesNo = settled('yes-no', now - 8 * minute)
    .say('The total now rounds once, after tax.')
    .ask(paidQuestion)

  const answered = investigate('answered', now - 12 * minute)
    .after(2)
    .say('The total rounds each line before it adds tax. Before I patch it, I need four decisions.')
    .ask(backfillQuestions)
    .after(40)
    .answer({
      _tag: 'Answered',
      answers: [
        { choices: ['After tax'] },
        { choices: ['Three lines', 'Zero tax'] },
        { choices: [], text: 'rounds a three-line order once' },
        { choices: [], text: 'Keep the stored invoices as they are.' },
      ],
    })
    .call('apply_patch', { input: patch })
    .after(2)
    .finish()
    .call('exec_command', { cmd: 'bun test ./src/billing' })
    .after(9)
    .finish(exited(0))
    .say('The total now rounds once, after tax, and the test covers both orders.')
    .end()

  const turns = settled('turns', now - 90 * minute)
    .say(
      'The total now rounds once, after tax. The API and the nightly job both build invoices through roundInvoiceTotal, so one change covers both paths. The billing tests pass, and the order from the report now totals the same amount on the invoice and in the ledger.',
    )
    .end()
    .after(60)
    .input('Do the stored invoices from last month still carry the old totals?')
    .after(2)
    .call('search', { pattern: 'invoice_total', path: 'src/billing/migrations' })
    .after(1)
    .finish()
    .say(
      'Yes. The change only affects new invoices. Stored invoices keep the totals they had when they were issued, so 214 invoices from last month still differ by one cent from a fresh calculation. None of them is paid yet.',
    )
    .end()
    .after(45)
    .input('Write a backfill for the unpaid ones, but do not run it.')
    .after(2)
    .call('apply_patch', { input: patch })
    .after(2)
    .finish()
    .call('exec_command', { cmd: 'bun test ./src/billing' })
    .after(7)
    .finish(exited(0))
    .say(
      'The backfill recalculates each unpaid invoice with the new rounding and writes the new total only when it differs. It runs in batches of 100 and logs every change. I did not run it. The tests cover a changed invoice, an unchanged invoice, and a paid invoice that it skips.',
    )
    .end()
    .after(30)
    .input('Summarize the change for the release notes.')
    .after(2)
    .say(
      'Invoice totals now round once, after tax, so multi-line orders no longer drift by a cent. A backfill recalculates unpaid invoices from before the fix. Paid invoices keep their original totals.',
    )
    .end()

  const silent = investigate('no-reply', now - 70 * minute)
    .after(2)
    .end()

  const interrupted = investigate('interrupted', now - 75 * minute).call('exec_command', {
    cmd: 'bun run test',
  })

  const images = settled('images', now - 100 * minute)
    .say('The progress bar reads the completed steps from the draft.')
    .end()
    .after(30)
    .input('Here is the reopen screen.', [previewImage('reopen-0.png')])
    .withhold()
    .after(2)
    .say('I could not read the image. Can you send it again?')
    .end()
    .after(30)
    .input('', [previewImage('reopen-screen.png')])
    .after(2)
    .say('I see the bar at 0% on the reopened quote.')
    .end()
    .after(30)
    .input('Compare it with the fixed screen. The capture log and my notes are attached.', [
      previewImage('reopen-fixed.png'),
      previewFile(
        'capture.log',
        'text/plain',
        '12:01:04 open /quotes/42/edit\n12:01:05 progress 0%\n12:01:09 saved step 3 of 5\n',
      ),
      previewFile(
        'pasted-text.txt',
        'text/plain',
        'The bar must show the saved step after a quote is reopened.\n'.repeat(600),
      ),
    ])
    .after(2)
    .cell()
    .nested('exec_command', { cmd: 'bun run capture' }, exited(0))
    .endCell()
    .show([previewImage('before.png'), previewImage('after.png')])
    .after(2)
    .say('The reopened quote now starts at the saved step.')
    .end()

  return [
    {
      id: 'case-awaiting',
      title: 'Awaiting first output',
      status: 'Running',
      events: awaiting.events,
      detail: { runId: awaiting.runId, runStartedAt: now - 3000 },
    },
    {
      id: 'case-working',
      title: 'Working',
      status: 'Running',
      events: withPreviewUsage(working.events, {
        usage: { input: 5160, output: 2180, cacheRead: 35_800, cacheWrite: 1640 },
        timing: { timeToFirstTokenMs: 640, generationMs: 28_680 },
      }),
      detail: {
        runId: working.runId,
        runStartedAt: now - 83_000,
        meters: { context: 14, contextSize: { tokens: 28_000, window: 200_000 } },
      },
    },
    {
      id: 'case-streaming',
      title: 'Streaming the reply',
      status: 'Running',
      events: withPreviewUsage(streaming.events, {
        usage: { input: 2610, output: 816, cacheRead: 8900, cacheWrite: 940 },
        timing: { timeToFirstTokenMs: 320, generationMs: 8680 },
      }),
      detail: {
        runId: streaming.runId,
        runStartedAt: now - 41_000,
        meters: { context: 5, contextSize: { tokens: 10_000, window: 200_000 } },
        streaming: 'The total now rounds once, after tax. I am',
      },
    },
    {
      id: 'case-worked',
      title: 'Worked',
      status: 'Done',
      events: withPreviewUsage(worked.events),
      detail: {
        meters: { context: 7, contextSize: { tokens: 14_000, window: 200_000 } },
      },
    },
    {
      id: 'case-references',
      title: 'GitHub references',
      status: 'Done',
      events: references.events,
    },
    {
      id: 'case-narrating',
      title: 'Narrating a live run',
      status: 'Running',
      events: narrating.events,
      detail: { runId: narrating.runId, runStartedAt: now - 95_000 },
    },
    { id: 'case-narrated', title: 'Narrated mid-run', status: 'Done', events: narrated.events },
    { id: 'case-code-mode', title: 'Code mode cell', status: 'Done', events: codeMode.events },
    {
      id: 'case-retrying',
      title: 'Retrying a model request',
      status: 'Running',
      events: retrying.events,
      detail: { runId: retrying.runId, runStartedAt: now - 26_000 },
    },
    { id: 'case-compacted', title: 'Compacted history', status: 'Done', events: compacted.events },
    {
      id: 'case-usage-limit',
      title: 'Run failed on a usage limit',
      status: 'Failed',
      events: failed.events,
      detail: { failure: usageLimit },
    },
    {
      id: 'case-paused',
      title: 'Run paused while signed out',
      status: 'Failed',
      events: paused.events,
      detail: { runId: paused.runId, failure: signedOut },
    },
    { id: 'case-cancelled', title: 'Run cancelled', status: 'Idle', events: cancelled.events },
    {
      id: 'case-question',
      title: 'Waiting for an answer',
      status: 'Waiting',
      events: question.events,
      detail: question.waiting(),
    },
    {
      id: 'case-yes-no',
      title: 'Waiting for a yes or no',
      status: 'Waiting',
      events: yesNo.events,
      detail: yesNo.waiting(),
    },
    { id: 'case-answered', title: 'Answered questions', status: 'Done', events: answered.events },
    ...visualCases(now),
    { id: 'case-no-reply', title: 'Ended without a reply', status: 'Done', events: silent.events },
    { id: 'case-turns', title: 'Several turns', status: 'Done', events: turns.events },
    { id: 'case-images', title: 'Images in messages', status: 'Done', events: images.events },
    {
      id: 'case-interrupted',
      title: 'Interrupted by a restart',
      status: 'Failed',
      events: interrupted.events,
      detail: {
        failure: { reason: 'RunInterrupted', message: 'The server stopped during the run.' },
      },
    },
  ]
}
