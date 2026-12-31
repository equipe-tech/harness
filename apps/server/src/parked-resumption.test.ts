import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { makeCanResume } from './parked-resumption.ts'
import { run } from './scenario.test-utils.ts'
import { projectPair } from './thread-requests.fixture.ts'

test('the switch stops a parked run from resuming for a notice but not for a worker reply', () =>
  run(
    Effect.gen(function* () {
      const { database, target, allow } = yield* projectPair
      const canResume = makeCanResume(database, () => Effect.succeed(false))
      const noticed = { resumable: false, noticed: true, parked: true }

      expect(yield* canResume(target, noticed)).toBe(true)

      yield* allow(false)

      expect(yield* canResume(target, noticed)).toBe(false)
      expect(yield* canResume(target, { ...noticed, resumable: true })).toBe(true)
    }),
  ))
