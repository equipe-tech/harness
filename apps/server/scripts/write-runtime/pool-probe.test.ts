import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { RoomId } from '@harness/contracts/room'
import { ThreadSequence } from '@harness/contracts/thread-event'

import { makePoolProbe } from './pool-probe.ts'

test('a cap split survives dispatch and a cancelled member cannot steal another receipt', () => {
  const probe = makePoolProbe(() => 3)
  const writer = probe.ticket(false)
  const reader = probe.ticket(true)
  const removed = probe.enqueue('Append', 'removed', 0)
  const batch = probe.batch('Append', removed)
  const left = probe.enqueue('Append', 'left', 1)

  batch.members.push(left)

  probe.split(batch, true, false)

  const right = probe.enqueue('Append', 'right', 2)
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

  later.members.push(probe.enqueue('Append', 'left', 1))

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

test('a room read labels its append with the room guard on the active turn', () => {
  const probe = makePoolProbe(() => 2)
  const ticket = probe.ticket(false)
  const thread = ThreadId.make('member')
  const room = RoomId.make('build')
  const member = probe.enqueue('Append', thread, 0)
  const batch = probe.batch('Append', member)

  probe.dispatch(batch, { probeWorker: ticket.id }, 1)

  probe.post(ticket, {
    _tag: 'Append',
    id: 1,
    group: [
      {
        threadId: thread,
        recordedAt: 20,
        unless: { room: { thread, room, through: 3, unread: 1 } },
        events: [
          {
            _tag: 'RoomPostsRead',
            runId: RunId.make('run'),
            room,
            through: 3,
            older: 0,
            posts: [{ sequence: 3, author: null, text: 'Ready', postedAt: 10 }],
          },
        ],
      },
    ],
  })

  expect(member).toMatchObject({ guard: 'room', types: ['RoomPostsRead'], turn: 2 })
})

const guarded = () => {
  const probe = makePoolProbe(() => 2)
  const ticket = probe.ticket(false)
  const threadId = ThreadId.make('waiting')

  const post = (id: number, waits: ReadonlyArray<number>) => {
    const member = probe.enqueue('Append', threadId, 0)
    const group = probe.batch('Append', member)

    probe.dispatch(group, { probeWorker: ticket.id }, 1)

    const write = {
      threadId,
      events: [{ _tag: 'RunEnded', runId: RunId.make('run') } as const],
      recordedAt: 20,
      unless: { threadId, waits },
    }

    probe.post(ticket, { _tag: 'Append', id, group: [write] })

    return member
  }

  return { probe, ticket, post }
}

test('a superseded wait does not consume the retry receipt or keep its thread pending', () => {
  const { probe, ticket, post } = guarded()
  const stale = post(1, [3, 4])

  probe.ack(ticket, { _tag: 'Append', id: 1, value: [{ _tag: 'Superseded' }] })

  probe.joined(stale)

  const retry = post(2, [4])

  probe.ack(ticket, {
    _tag: 'Append',
    id: 2,
    value: [
      { _tag: 'Committed', receipts: [{ sequence: ThreadSequence.make(8), recordedAt: 20 }] },
    ],
  })

  probe.joined(retry)

  expect(stale).toMatchObject({ guard: 'waits', reply: 'Superseded', turn: 2 })
  expect(stale).not.toHaveProperty('receipts')
  expect(retry).toMatchObject({ pendingKey: 0, turn: 2, receipts: [[8, 20]] })
})

test('an incomplete committed reply cannot count as a successful retry', () => {
  const { probe, ticket, post } = guarded()

  post(1, [3])

  expect(() =>
    probe.ack(ticket, {
      _tag: 'Append',
      id: 1,
      value: [{ _tag: 'Committed', receipts: [] }],
    }),
  ).toThrow('Append receipt count mismatch')
})
