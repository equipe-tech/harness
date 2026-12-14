import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { checkDesktopReport } from './desktop-report.ts'

test('denies a Desktop file created after the reply even if it preserved an older edit time', () => {
  const check = checkDesktopReport(
    { startedAt: 100, recordedAt: 200 },
    { birthtimeMs: 201n, mtimeMs: 150n },
  )

  expect(Effect.runSync(Effect.flip(check)).reason).toBe('NotFound')
})
