import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { deliveryRoom, queued, timed } from './room-delivery.fixture.ts'

const runId = RunId.make('first')

test('deleting a recipient preserves queued and accepted deliveries but not an unsent one', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store } = room
      const { catalog } = yield* room.server()

      yield* room.save('Accepted')

      yield* room.save('Queued')

      yield* room.save('Pending')

      yield* store.appendBatch(target, [
        queued(target, 'Accepted'),
        { _tag: 'InputAccepted', inputId: InputId.make('room:Accepted'), runId },
        { _tag: 'RunEnded', runId },
        queued(target, 'Queued'),
      ])

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      expect(yield* room.state('Accepted')).toEqual({ thread: target, state: 'Sent' })
      expect(yield* room.state('Queued')).toEqual({ thread: target, state: 'Sent' })
      expect(yield* room.state('Pending')).toEqual({ thread: target, state: 'Left' })
    }),
  ))
