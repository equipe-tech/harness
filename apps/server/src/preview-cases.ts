import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Schema } from 'effect'

const completed: ToolOutcome = { _tag: 'Completed', content: '' }

const exited = (code: number): ToolOutcome => ({
  _tag: 'Completed',
  content: { exit_code: code, output: '' },
})

const workerThread = ThreadId.make('court-index')

const record = (name: string, startedAt: number) => {
  const runId = RunId.make(`${name}-run`)
  const responseId = ResponseId.make(`${name}-response`)
  const cellId = CellId.make(`${name}-cell`)
  const events: Array<ThreadEvent> = []
  const open: Array<ToolCallId> = []
  let at = startedAt

  const add = (event: ThreadEventData) => {
    events.push({ ...event, sequence: ThreadSequence.make(events.length + 1), recordedAt: at })
  }

  const nextCall = () => {
    const toolCallId = ToolCallId.make(`${name}-call-${events.length}`)

    open.push(toolCallId)

    return toolCallId
  }

  const lastCall = () => open.pop() ?? ToolCallId.make(`${name}-call`)

  const startCall = (tool: string, args: Schema.Json) => {
    const toolCallId = nextCall()

    add({
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'ToolCall', toolCallId, name: tool, arguments: args },
    })

    add({ _tag: 'ToolCallStarted', runId, toolCallId })

    return toolCallId
  }

  const recorder = {
    runId,
    events,
    after: (seconds: number) => {
      at += seconds * 1000

      return recorder
    },
    input: (text: string) => {
      const inputId = InputId.make(`${name}-input-${events.length}`)

      add({ _tag: 'InputQueued', inputId, text, delivery: 'Interrupt', attachments: [] })

      add({ _tag: 'InputAccepted', inputId, runId })

      return recorder
    },
    thought: (text: string) => {
      add({ _tag: 'ItemCompleted', runId, responseId, item: { _tag: 'Reasoning', text } })

      return recorder
    },
    say: (text: string) => {
      add({ _tag: 'ItemCompleted', runId, responseId, item: { _tag: 'AssistantText', text } })

      return recorder
    },
    call: (tool: string, args: Schema.Json) => {
      startCall(tool, args)

      return recorder
    },
    cell: () => {
      add({ _tag: 'CellStarted', runId, cellId, toolCallId: startCall('exec', '') })

      return recorder
    },
    endCell: () => {
      add({ _tag: 'CellEnded', runId, cellId, status: 'Completed' })

      return recorder
    },
    nested: (tool: string, args: Schema.Json, outcome: ToolOutcome = completed) => {
      const toolCallId = ToolCallId.make(`${name}-nested-${events.length}`)
      const line = events.length

      add({
        _tag: 'ToolCallStarted',
        runId,
        toolCallId,
        nested: { cellId, line, name: tool, arguments: args },
      })

      at += 1000

      add({ _tag: 'ToolCallFinished', runId, toolCallId, outcome, nested: { cellId, line } })

      return recorder
    },
    finish: (outcome: ToolOutcome = completed) => {
      add({ _tag: 'ToolCallFinished', runId, toolCallId: lastCall(), outcome })

      return recorder
    },
    ask: (question: string, options: ReadonlyArray<string>) => {
      const toolCallId = nextCall()

      add({ _tag: 'QuestionAsked', runId, toolCallId, question, options })

      return recorder
    },
    delegate: (task: string) => {
      const toolCallId = nextCall()

      add({ _tag: 'TaskDelegated', runId, toolCallId, worker: workerThread, task })

      return recorder
    },
    retry: (attempt: number, wait = 8000) => {
      add({
        _tag: 'ResponseRetryScheduled',
        runId,
        responseId,
        reason: 'RateLimited',
        attempt,
        retryAt: at + wait,
      })

      return recorder
    },
    compact: () => {
      add({
        _tag: 'HistoryCompacted',
        runId,
        reason: 'Trigger',
        firstKept: ThreadSequence.make(1),
        summary: '',
        excerpts: [],
        dropped: 0,
      })

      return recorder
    },
    pause: (failure: RunFailure) => {
      add({ _tag: 'RunPaused', runId, ...failure })

      return recorder
    },
    cancel: () => {
      add({ _tag: 'RunCancelled', runId })

      return recorder
    },
    end: (failure?: RunFailure) => {
      add(failure ? { _tag: 'RunEnded', runId, failure } : { _tag: 'RunEnded', runId })

      return recorder
    },
  }

  return recorder
}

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

const usageLimit: RunFailure = {
  reason: 'UsageLimitReached',
  message: 'The provider usage limit was reached.',
}

const signedOut: RunFailure = {
  reason: 'SignedOut',
  message: 'The provider account is signed out.',
}

export type PreviewCase = Pick<ThreadSummary, 'title' | 'status'> & {
  readonly id: string
  readonly events: ReadonlyArray<ThreadEvent>
  readonly detail?: Partial<ThreadDetail>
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

export const previewDossier = (now: number): ReadonlyArray<ThreadEvent> =>
  record('dossier', now - 2 * 60_000)
    .input(
      'When a dossier is reopened the progress resets to zero. Keep the saved progress and add a regression test.',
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
    .say('The total now rounds once, after tax. The billing tests pass.')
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
    .ask('Should the backfill rewrite invoices that are already paid?', [
      'Rewrite them',
      'Skip them',
    ])

  const delegated = record('delegated', now - 95_000)
    .input('Audit the rounding in the API and in the nightly job.')
    .after(3)
    .delegate('Audit the rounding in src/api and report each call site.')
    .delegate('Audit the rounding in src/jobs and report each call site.')
    .after(40)
    .finish()

  const silent = investigate('no-reply', now - 70 * minute)
    .after(2)
    .end()

  const interrupted = investigate('interrupted', now - 75 * minute).call('exec_command', {
    cmd: 'bun run test',
  })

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
      detail: {
        runId: question.runId,
        pendingQuestion: {
          runId: question.runId,
          toolCallId: ToolCallId.make('ask'),
          question: 'Should the backfill rewrite invoices that are already paid?',
          options: ['Rewrite them', 'Skip them'],
        },
      },
    },
    {
      id: 'case-delegated',
      title: 'Delegated tasks',
      status: 'Running',
      events: delegated.events,
      detail: { runId: delegated.runId, runStartedAt: now - 95_000 },
    },
    { id: 'case-no-reply', title: 'Ended without a reply', status: 'Done', events: silent.events },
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
