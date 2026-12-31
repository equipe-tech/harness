import { expect, test } from 'bun:test'

import { preserveRoomReceipts, queuedRoomDeliveries } from '@harness/agent-loop/room-deliveries'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'

import { recordPlans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import { deliveryRoom, queued, timed } from './room-delivery.fixture.ts'

test('room receipt recovery and deletion seek the queue by thread and input ID', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { sql, target, store } = room

      yield* sql`
        WITH RECURSIVE history(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 10000
        )
        INSERT INTO thread_events (thread_id, sequence, payload)
        SELECT ${target}, n, json_object(
          '_tag', 'InputQueued', 'inputId', 'history:' || n, 'text', 'Prior request',
          'mentions', json('[]'), 'attachments', json('[]'), 'delivery', 'FollowUp'
        ) FROM history
      `

      yield* room.save('Sent')

      yield* sql`UPDATE room_deliveries SET state = 'Sent'`

      yield* room.save('Pending')

      yield* store.appendBatch(target, [queued(target, 'Sent'), queued(target, 'Pending')])

      const { transformer, plans } = recordPlans()

      const query = yield* queuedRoomDeliveries(sql, 0).pipe(
        Effect.provideService(Statement.CurrentTransformer, transformer),
      )

      const startup = yield* plans(sql)

      yield* preserveRoomReceipts(sql, [target]).pipe(
        Effect.provideService(Statement.CurrentTransformer, transformer),
      )

      const deletion = yield* plans(sql)
      const receiptSeek = /thread_events_input_receipt \(thread_id=\? AND <expr>=\?\)/u

      expect(query).toMatchObject([{ inputId: 'room:Sent' }])
      expect(yield* room.state('Pending')).toMatchObject({ state: 'Sent' })

      expect(startup.join('\n')).toMatch(receiptSeek)
      expect(deletion.join('\n')).toMatch(receiptSeek)
    }),
  ))
