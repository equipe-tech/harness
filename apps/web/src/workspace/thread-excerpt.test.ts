import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'

import { threadDetail } from '../app-scene.test-utils.ts'
import { threadExcerpt } from './thread-excerpt.ts'

const thread = threadDetail({
  id: ThreadId.make('totals'),
  title: 'Totals',
  project: '/work',
  projectName: 'Work',
  provider: 'Codex',
  status: 'Waiting',
  lastActivityAt: null,
})

const message = (sequence: number, role: 'User' | 'Assistant', text: string) =>
  ({ _tag: 'Message', sequence, role, text, sentAt: null }) as const

test('keeps the last prompt, the plain start of its final answer and the pending question', () => {
  const answer = '## Done\n\nIt **rounds** once in [totals.ts](/work/totals.ts).\n\n- `sum`\n- tax'

  expect(
    threadExcerpt({
      ...thread,
      branch: 'fix/totals',
      timeline: [
        message(1, 'User', 'Read the code.'),
        message(2, 'Assistant', 'Read.'),
        message(3, 'User', 'Fix   the\nrounding.'),
        { ...message(4, 'Assistant', answer), final: true },
        message(5, 'Assistant', 'Watching the build.'),
      ],
      pendingQuestion: {
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('call'),
        questions: [{ question: 'Which rate?', field: 'ShortText', options: [] }],
      },
    }),
  ).toEqual({
    prompt: 'Fix the rounding.',
    answer: 'Done\nIt rounds once in totals.ts.\n• sum\n• tax',
    question: 'Which rate?',
    branch: 'fix/totals',
  })
})

test('leaves the answer of an earlier prompt out of a prompt without a reply', () => {
  const { prompt, answer } = threadExcerpt({
    ...thread,
    timeline: [
      message(1, 'User', 'Read the code.'),
      message(2, 'Assistant', 'Read.'),
      message(3, 'User', 'Fix the rounding.'),
    ],
  })

  expect([prompt, answer]).toEqual(['Fix the rounding.', null])
})

test('shows the turn of an agent request, not the user prompt before it', () => {
  const { prompt, answer } = threadExcerpt({
    ...thread,
    timeline: [
      message(1, 'User', 'Fix the rounding.'),
      { ...message(2, 'Assistant', 'Rounded once.'), final: true },
      {
        ...message(3, 'User', 'Check the ledger.'),
        role: 'Agent',
        origin: { kind: 'Request', thread: ThreadId.make('ledger'), request: InputId.make('ask') },
      },
      message(4, 'Assistant', 'Checking the ledger.'),
    ],
  })

  expect([prompt, answer]).toEqual(['Request: Check the ledger.', 'Checking the ledger.'])
})

test('leaves queued input out, so a question keeps the prompt that led to it', () => {
  const { prompt, answer } = threadExcerpt({
    ...thread,
    timeline: [
      message(1, 'User', 'Fix the rounding.'),
      message(2, 'Assistant', 'Which rate applies?'),
      { ...message(3, 'User', 'Then write the notes.'), queued: true },
    ],
  })

  expect([prompt, answer]).toEqual(['Fix the rounding.', 'Which rate applies?'])
})

test('shows the last message that the user added before the run answered', () => {
  const { prompt, answer } = threadExcerpt({
    ...thread,
    timeline: [
      message(1, 'User', 'Fix the rounding.'),
      { ...message(2, 'User', 'Only for invoices.'), joined: true },
      message(3, 'Assistant', 'Done.'),
    ],
  })

  expect([prompt, answer]).toEqual(['Only for invoices.', 'Done.'])
})
