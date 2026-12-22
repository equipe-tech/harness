import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { makeTimelineBases } from './timeline-bases.ts'

const detail = (sequence: number, text = 'x'.repeat(100)): ThreadDetail => ({
  id: ThreadId.make('bases'),
  project: '/work',
  projectName: 'work',
  title: 'Thread',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
  runStartedAt: null,
  sequence,
  timeline: [{ _tag: 'Message', sequence: 1, role: 'User', text, sentAt: null }],
})

test('the least recently updated watch falls back to a detail when the bases exceed the budget', () => {
  const bases = makeTimelineBases(1000)
  const [first, second, third] = [bases.open(), bases.open(), bases.open()]

  first.frame(detail(1))

  second.frame(detail(1))

  expect(first.frame(detail(2))._tag).toBe('Patch')

  third.frame(detail(1))

  expect(first.frame(detail(3))._tag).toBe('Patch')
  expect(second.frame(detail(2))).toEqual({ _tag: 'Detail', thread: detail(2) })
})

test('a closed watch returns its share of the budget', () => {
  const bases = makeTimelineBases(1000)
  const [first, second, third] = [bases.open(), bases.open(), bases.open()]

  first.frame(detail(1))

  second.frame(detail(1))

  second.close()

  third.frame(detail(1))

  expect(first.frame(detail(2))._tag).toBe('Patch')
})

test('a timeline above the budget and an older read always send a detail', () => {
  const bases = makeTimelineBases(1000)
  const large = bases.open()
  const stale = bases.open()

  large.frame(detail(1, 'x'.repeat(1000)))

  stale.frame(detail(5))

  expect(large.frame(detail(2))._tag).toBe('Detail')
  expect([stale.frame(detail(4))._tag, stale.frame(detail(6))._tag]).toEqual(['Detail', 'Detail'])
})
