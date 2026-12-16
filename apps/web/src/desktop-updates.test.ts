import { expect, test } from 'bun:test'

import type { DesktopUpdateState } from '@harness/contracts/desktop-update'
import { Effect, Stream } from 'effect'

import { desktopUpdateArrivals } from './desktop-updates.ts'

const idle: DesktopUpdateState = {
  currentVersion: '1.3.0',
  status: 'Idle',
  version: null,
  percent: null,
  releaseNotes: null,
  releaseUrl: null,
  failure: null,
  notApplied: null,
}

const ready: DesktopUpdateState = { ...idle, status: 'Ready', version: '1.4.0' }

test('delivers a push that arrives while the initial read is pending before that read', async () => {
  const initial = Promise.withResolvers<DesktopUpdateState>()
  let push: ((state: DesktopUpdateState) => void) | undefined

  const arrivals = desktopUpdateArrivals({
    read: () => {
      push?.(ready)

      initial.resolve(idle)

      return initial.promise
    },
    check: () => Promise.resolve(),
    install: () => Promise.resolve('Cancelled'),
    subscribe: (listener) => {
      push = listener

      return () => {
        push = undefined
      }
    },
  })

  const delivered = await Effect.runPromise(Stream.runCollect(Stream.take(arrivals, 2)))

  expect(delivered.map(({ initial, state }) => [initial, state.status])).toEqual([
    [false, 'Ready'],
    [true, 'Idle'],
  ])
})
