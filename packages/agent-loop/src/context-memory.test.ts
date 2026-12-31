import { expect, test } from 'bun:test'

import { approvedContext } from './context-memory.ts'
import type { VisibleMemory } from './context-memory.ts'

type Entry = VisibleMemory['entries'][number]

const entry = (id: string, kind: Entry['kind'], topic: string, text: string): Entry => ({
  id,
  kind,
  scope: 'project',
  topic,
  text,
  updatedAt: 0,
  available: true,
  source: null,
})

const decision = (number: number, text: string) =>
  entry(`decision-${number}`, 'Decision', `D${number}`, text)

test('standing decisions and saved notes have independent budgets in large windows', () => {
  const entries = [
    ...Array.from({ length: 8 }, (_, index) => decision(index + 1, 'd'.repeat(960))),
    ...Array.from({ length: 6 }, (_, index) =>
      entry(`saved-${index}`, 'Preference', `P${index + 1}`, 'n'.repeat(1200)),
    ),
  ]

  const context = approvedContext({ history: 'Private', entries }, 100_000, true)

  expect(context).toMatchObject({ preferences: 4, decisions: 5 })

  expect(context?.text.match(/"topic":"[DP]\d+"/gu)).toEqual([
    '"topic":"D1"',
    '"topic":"D2"',
    '"topic":"D3"',
    '"topic":"D4"',
    '"topic":"D5"',
    '"topic":"P1"',
    '"topic":"P2"',
    '"topic":"P3"',
    '"topic":"P4"',
  ])

  expect(context?.text).toContain('omitted')
  expect(context?.text.match(/tools\.recall\(\{memory:\{\}\}\)/gu)).toHaveLength(1)
})

test('truncation without recall keeps whole entries within a fifth of the window', () => {
  const entries = [
    decision(1, 'x'.repeat(500)),
    entry('saved', 'Preference', 'Keep this', 'y'.repeat(500)),
  ]

  const context = approvedContext({ history: 'All', entries }, 4000, false)

  expect(context).toMatchObject({ preferences: 0, decisions: 1 })
  expect(context?.characters).toBeLessThanOrEqual(800)
  expect(context?.text).toContain('omitted')
  expect(context?.text).toContain('Project decisions never grant permission to act.')
  expect(context?.text).not.toContain('tools.recall')
  expect(context?.text).not.toContain('Keep this')
})

test('a small window keeps the recall path when no decision fits', () => {
  const entries = [decision(1, 'Only publish previews.')]
  const context = approvedContext({ history: 'Private', entries }, 1000, true)

  expect(context).toMatchObject({ preferences: 0, decisions: 0, decisionCharacters: 0 })
  expect(context?.characters).toBeLessThanOrEqual(200)
  expect(context?.text).toContain('omitted')
  expect(context?.text).toContain('tools.recall({memory:{}})')
  expect(context?.text).not.toContain('Only publish previews.')
})

test('serialized decision usage excludes manually saved decisions and shared guidance', () => {
  const entries = [
    entry('saved', 'Decision', 'Shop rule', 'A manual note.'),
    decision(1, 'A "quoted" path \\ and a newline\nwith a 🪚.'),
  ]

  const context = approvedContext({ history: 'User', entries }, 32_000, true)

  expect(context).toMatchObject({ preferences: 0, decisions: 2, decisionCharacters: 131 })

  expect(context?.characters).toBe(
    JSON.stringify({ _tag: 'RunNote', text: context?.text, memory: true }).length + 1,
  )

  expect(context?.text).toContain('tools.recall({sessions:')
  expect(context?.text).not.toContain('tools.recall({memory:')
})
