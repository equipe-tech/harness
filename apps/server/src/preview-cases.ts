import { ThreadId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { RunFailure, ThreadEvent } from '@harness/contracts/thread-event'

import { previewImage } from './preview-images.ts'
import { exited, record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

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

const dossierPatch = [
  '*** Begin Patch',
  '*** Update File: features/dossier/dossier-progress.tsx',
  '@@',
  '-  const progress = fromDraft(draft)',
  '+  const progress = saved ?? fromDraft(draft)',
  '*** End Patch',
].join('\n')

const reopenScreen = previewImage('reopen-0.png')

const quoteDraft = 'apps/web/src/dossier/quote-draft.ts'

const dossierText = `${reopenScreen.name} The bar in @${quoteDraft} goes back to 0% when I reopen a saved quote. Run the tests and cover the reopen path.`

const quoteDraftStart = dossierText.indexOf(`@${quoteDraft}`)

const dossierWorker = { id: 'dossier-reopen-test', title: 'Quote reopen test' }

const dossierWorkerTask = 'Write a test that reopens a saved quote and checks the progress bar.'

const workerAsk = `Ask @${dossierWorker.title} to run the tests on @${quoteDraft}`

const workerAskMentions = [
  {
    start: 4,
    end: 5 + dossierWorker.title.length,
    target: { _tag: 'Worker' as const, thread: ThreadId.make(dossierWorker.id) },
  },
  {
    start: workerAsk.length - quoteDraft.length - 1,
    end: workerAsk.length,
    target: { _tag: 'File' as const, path: quoteDraft },
  },
]

export const previewDossierWorker = (now: number): PreviewCase => ({
  ...dossierWorker,
  status: 'Done',
  coordinator: 'dossier-progress',
  project: 'serra-corretora',
  events: record(dossierWorker.id, now - 100_000)
    .input(dossierWorkerTask)
    .after(3)
    .call('exec_command', { cmd: 'bun test ./dossier-progress.test.ts' })
    .after(6)
    .finish(exited(0))
    .after(1)
    .say('The reopen test passes on the fixed code and fails on the old one.')
    .end().events,
})

export const previewDossier = (now: number): ReadonlyArray<ThreadEvent> =>
  record('dossier', now - 2 * 60_000)
    .input(
      dossierText,
      [reopenScreen],
      [
        {
          start: 0,
          end: reopenScreen.name.length,
          target: { _tag: 'Image', attachmentId: reopenScreen.id },
        },
        {
          start: quoteDraftStart,
          end: quoteDraftStart + quoteDraft.length + 1,
          target: { _tag: 'File', path: quoteDraft },
        },
      ],
    )
    .after(3)
    .say(
      "The reset comes from the reopen path rebuilding the state from the draft. I'll read the progress feature first, then run its tests.",
    )
    .after(1)
    .call('search', { pattern: 'progress', path: 'apps/web/src/features/dossier' })
    .after(1)
    .finish()
    .call('read', { path: 'features/dossier/dossier-progress.tsx' })
    .after(1)
    .finish()
    .call('apply_patch', { input: dossierPatch })
    .after(2)
    .finish()
    .call('exec_command', { cmd: 'bun test ./dossier-progress.test.ts' })
    .after(8)
    .finish(exited(0))
    .after(2)
    .say(
      'Reopen now reads the saved progress instead of the draft. The new test fails on the old code and passes now.',
    )
    .after(2)
    .delegate(dossierWorkerTask, dossierWorker.id)
    .after(12)
    .reply(dossierWorker.id)
    .after(4)
    .input(workerAsk, [], workerAskMentions)
    .after(30)
    .input(
      'All four saved quotes show the bar at 0%.',
      [1, 2, 3, 4].map((quote) => previewImage(`reopen-${quote}.png`)),
    ).events

export const previewCases = (now: number): ReadonlyArray<PreviewCase> => {
  const minute = 60_000
  const awaiting = record('awaiting', now - 3000).input(request)

  const working = investigate('working', now - 83_000)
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
    .after(60)
    .input('Do the stored invoices from last month still carry the old totals?')
    .after(2)
    .call('search', { pattern: 'invoice_total', path: 'src/billing/migrations' })
    .after(1)
    .finish()
    .say(
      'Yes. The change only affects new invoices. Stored invoices keep the totals they had when they were issued, so 214 invoices from last month still differ by one cent from a fresh calculation. None of them is paid yet.',
    )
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
    .after(30)
    .input('Here is the reopen screen.', [previewImage('reopen-0.png')])
    .withhold()
    .after(2)
    .say('I could not read the image. Can you send it again?')
    .after(30)
    .input('', [previewImage('reopen-screen.png')])
    .after(2)
    .say('I see the bar at 0% on the reopened quote.')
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
      events: working.events,
      detail: { runId: working.runId, runStartedAt: now - 83_000 },
    },
    {
      id: 'case-streaming',
      title: 'Streaming the reply',
      status: 'Running',
      events: streaming.events,
      detail: {
        runId: streaming.runId,
        runStartedAt: now - 41_000,
        streaming: 'The total now rounds once, after tax. I am',
      },
    },
    { id: 'case-worked', title: 'Worked', status: 'Done', events: worked.events },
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
