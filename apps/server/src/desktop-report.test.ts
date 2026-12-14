import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { checkDesktopReport, readDesktopReport } from './desktop-report.ts'

test('denies a Desktop file created after the reply even if it preserved an older edit time', () => {
  const check = checkDesktopReport(
    { startedAt: 100, recordedAt: 200 },
    { birthtimeMs: 201n, mtimeMs: 150n },
  )

  expect(Effect.runSync(Effect.flip(check)).reason).toBe('NotFound')
})

test('withholds bytes if the descriptor changed during a read with the same size and edit time', () => {
  const before = {
    birthtimeMs: 110n,
    mtimeMs: 120n,
    mtimeNs: 120_000_000n,
    ctimeNs: 130_000_000n,
    nlink: 1n,
    size: 3n,
  }

  let current = before

  const read = Effect.sync(() => {
    current = { ...before, ctimeNs: 130_000_001n }

    return 'new'
  })

  const result = readDesktopReport(
    { startedAt: 100, recordedAt: 200 },
    before,
    read,
    Effect.sync(() => current),
  )

  expect(Effect.runSync(Effect.flip(result)).reason).toBe('NotFound')
})
