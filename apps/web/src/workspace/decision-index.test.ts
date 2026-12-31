import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { defaultObserver } from '@harness/contracts/project-decisions'
import type { ProjectDecision, ProjectDecisions } from '@harness/contracts/project-decisions'

import { decisionAlternative, decisionStatus } from './decision-index.ts'

const thread = ThreadId.make('units')

const first: ProjectDecision = {
  number: 1,
  replaces: null,
  retired: true,
  choice: 'Use feet',
  instead: null,
  why: null,
  source: { thread, sequence: 1, revision: 0 },
  at: 1,
}

const middle: ProjectDecision = {
  ...first,
  number: 2,
  replaces: 1,
  choice: 'Use metres',
  source: { thread: ThreadId.make('other'), sequence: 1, revision: 0 },
  at: 2,
}

const last: ProjectDecision = {
  ...middle,
  number: 3,
  replaces: 2,
  retired: false,
  choice: 'Use centimetres',
  source: null,
  at: 3,
}

const view: ProjectDecisions = {
  thread,
  project: '/work/shop',
  version: 'v1',
  observer: { ...defaultObserver, enabled: true },
  permitted: true,
  proposal: null,
  decisions: [last, middle, first],
}

test('points both retired decisions to the standing end of the chain', () => {
  expect(decisionStatus(first, view)).toBe('Changed · Now D3')
  expect(decisionStatus(middle, view)).toBe('Changed · Now D3')
  expect(decisionStatus(last, view)).toBe('Replaces D2')
})

test('shows the whole chain as retired when its final decision is retired', () => {
  const retired = { ...last, retired: true }
  const snapshot = { ...view, decisions: [retired, middle, first] }

  expect(decisionStatus(first, snapshot)).toBe('Retired')
  expect(decisionStatus(middle, snapshot)).toBe('Retired')
  expect(decisionStatus(retired, snapshot)).toBe('Retired')
})

test('shows a decision as retired when its replacement is forgotten and a later one stands', () => {
  const snapshot = { ...view, version: 'v2', decisions: [last, first] }

  expect(decisionStatus(first, snapshot)).toBe('Retired')
})

test('a replacement of only the condition keeps its explicit alternative and adds no other', () => {
  const prior = { ...middle, instead: 'feet' }
  const scoped = { ...prior, number: 3, replaces: 2, retired: false, appliesWhen: 'On drawings' }
  const snapshot = { ...view, version: 'v3', decisions: [scoped, prior] }
  const plain = { ...view, version: 'v4', decisions: [{ ...scoped, instead: null }, middle] }

  expect(decisionAlternative(scoped, snapshot)).toBe('instead of feet')
  expect(decisionAlternative({ ...scoped, instead: null }, plain)).toBeNull()
})
