import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'

import { makePoolProbe } from './pool-probe.ts'

test('a cap split survives dispatch and a cancelled member cannot steal another receipt', () => {
  const probe = makePoolProbe(() => 3)
  const writer = probe.ticket(false)
  const reader = probe.ticket(true)
  const removed = {}
  const batch = probe.batch('Append', probe.enqueue('Append', removed, 'removed', 0))
  const left = probe.enqueue('Append', {}, 'left', 1)

  batch.members.push(left)

  probe.split(batch, true, false)

  const right = probe.enqueue('Append', {}, 'right', 2)
  const later = probe.batch('Append', right)

  probe.cancel(batch, removed, 1)

  probe.dispatch(batch, { probeWorker: writer.id }, 1)

  const write = {
    threadId: ThreadId.make('left'),
    events: [{ _tag: 'RunEnded', runId: RunId.make('one') } as const],
    recordedAt: 20,
  }

  probe.post(writer, { _tag: 'Append', id: 1, group: [write] })

  probe.post(reader, { _tag: 'Query', id: 1, text: 'SELECT 1', params: [], safeIntegers: false })

  probe.ack(reader, { _tag: 'Query', id: 1, value: [] })

  probe.ack(writer, {
    _tag: 'Append',
    id: 1,
    value: [
      { _tag: 'Committed', receipts: [{ sequence: ThreadSequence.make(4), recordedAt: 20 }] },
    ],
  })

  probe.joined(left)

  later.members.push(probe.enqueue('Append', {}, 'left', 1))

  probe.barrier([{ group: { trace: later } }])

  const trace = probe.poolSnapshot()

  expect(trace.messages).toMatchObject([
    { worker: 1, batch: 0, reply: 'Append' },
    { worker: 2, reply: 'Query' },
  ])

  expect(trace.batches).toMatchObject([
    {
      close: 'full',
      cancelled: 1,
      size: 1,
      members: [{ key: 'removed' }, { key: 'left', turn: 3, occupancy: 1, receipts: [[4, 20]] }],
    },
    {
      close: 'barrier',
      members: [
        { key: 'right', occupancy: 2 },
        { key: 'left', occupancy: 1, pendingKey: 0 },
      ],
    },
  ])
})
