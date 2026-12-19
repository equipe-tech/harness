import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { makeRetrievalMeasurement } from './memory-retrieval.ts'

test('counts distinct evidence sessions and ignores matching distractors for both rankings', async () => {
  const input = JSON.stringify({
    question_id: 'receipt_abs',
    question_type: 'multi-session',
    question: 'cafe',
    answer_session_ids: ['east', 'west'],
    haystack_session_ids: ['east', 'west', 'north'],
    haystack_sessions: [
      [{ role: 'user', content: 'Café east' }],
      [
        { role: 'user', content: 'Cafe west' },
        { role: 'assistant', content: 'Cafe west' },
      ],
      [{ role: 'user', content: 'Cafe north' }],
    ],
  })

  const result = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(makeRetrievalMeasurement, (measure) => measure(input, 0))),
  )

  expect(result).toMatchObject({ abstention: true, sources: 2, matches: 1, indexed: 2 })
})
