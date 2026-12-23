import { expect, test } from 'bun:test'

import { pushedLabel } from './repository-list.ts'

const now = new Date(2026, 11, 9, 12).getTime()

const hour = 60 * 60 * 1000

test('labels a push by its age and falls back to the date after a week', () => {
  expect(
    [0.25, 5, 30, 24 * 8, 24 * 400].map((hours) => pushedLabel(now - hours * hour, now)),
  ).toEqual(['15m ago', '5h ago', '1d ago', 'Dec 1', 'Nov 4, 2025'])
})
