import { expect, test } from 'bun:test'

import { evidenceSummary, factLinks } from './dolphin-retrieval.ts'

test('counts each required fact once across alternative sessions, repeated hits and distractors', () => {
  const result = evidenceSummary()

  const sources = new Map([
    [1, 'east'],
    [4, 'west'],
    [6, 'west'],
    [9, 'north'],
    [12, 'distractor'],
  ])

  const evidence = [['east', 'west'], ['west'], ['north']]

  result.add(0, [1, 4, 6, 12], evidence, sources)

  result.add(0, [6, 9], evidence, sources)

  result.add(0, [12], evidence, sources)

  expect(result.report()).toMatchObject({ tasks: 3, any: 2, all: 1, found: 5, total: 9 })
  expect(() => result.add(0, [25], evidence, sources)).toThrow('Unmapped event')
})

test('links facts to sessions across numeric ID forms and rejects ambiguous fixtures', () => {
  const facts = [
    { id: 1, source_session_ids: [42, '000007'] },
    { id: 2, source_session_ids: ['abc'] },
  ]

  const known = new Set(['000042', '000007', 'abc'])

  expect(factLinks({ facts }, known)([1, 2, 1])).toEqual([['000042', '000007'], ['abc']])
  expect(() => factLinks({ facts }, new Set(['000abc']))([2])).toThrow('Missing source for fact 2')

  expect(() =>
    factLinks({ facts: [...facts, { id: 1, source_session_ids: ['abc'] }] }, known),
  ).toThrow('Duplicate fact')
})
