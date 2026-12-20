import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { makeRetrievalMeasurement } from './memory-retrieval.ts'

const withoutEvidence = (id: string) => {
  const input = JSON.stringify({
    question_id: id,
    question_type: 'single-session-user',
    question: 'Orchid',
    answer_session_ids: [],
    haystack_session_ids: ['east'],
    haystack_sessions: [[{ role: 'user', content: 'Orchid' }]],
  })

  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(makeRetrievalMeasurement, (measure) => measure(input, 3))),
  )
}

test('records zero evidence for abstentions even when the question matches a distractor', async () => {
  const result = await withoutEvidence('flower_abs')

  expect(result).toMatchObject({ index: 3, abstention: true, sources: 0, matches: 0, indexed: 0 })
})

test('rejects an answerable case with no evidence sessions', async () => {
  await expect(withoutEvidence('flower')).rejects.toThrow('Missing evidence sessions.')
})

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
