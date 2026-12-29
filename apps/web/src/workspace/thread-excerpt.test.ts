import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'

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
