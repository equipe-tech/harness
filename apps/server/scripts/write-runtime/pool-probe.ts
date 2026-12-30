import type {
  AppendWrite,
  Lookup,
  WorkerRequest,
  WorkerResponse,
} from '../../../../packages/agent-loop/src/database-protocol.ts'
import type { WriterOperation } from '../../../../packages/agent-loop/src/database-statements.ts'

type Attempt = {
  id: number
  key: number | string
  thread?: string
  turn?: number | undefined
  types?: Array<string>
  guard?: 'waits' | 'coordination' | 'room' | 'events'
  requestedRows?: boolean
  enqueued: number
  waiting: number
  occupancy: number
  pendingKey?: number
  cancelledAt?: number
  interruptedAt?: number
  failedAt?: number
  joined?: number
  reply?: string
  receipts?: Array<[number, number]>
  rows?: number
}

type Batch = {
  index: number
  queue: string
  members: Array<Attempt>
  close?: 'duplicate' | 'full' | 'barrier' | 'dispatch' | 'cancelled' | 'failed'
  fullAndDuplicate?: boolean
  closedAt?: number
  dispatched?: number
  size?: number
  cancelled?: number
}

type Lease = {
  reader: boolean
  writerOperation?: typeof WriterOperation.Service
  admission: number | undefined
  start: number
  acquired?: number
  released?: number
  worker?: number
}

type Admission = {
  id: number
  priority: string
  policy: string
  depth: number
  available: number
  start: number
  admitted?: number
  rejected?: number
}

type Message = {
  worker: number
  reader: boolean
  lease: number | undefined
  id: number
  tag: string
  batch: number | undefined
  sql?: Array<[number, string | null]>
  posted: number
  sent?: number
  ack?: number
  reply?: string
}

type Ticket = {
  id: number
  reader: boolean
  lease: number | undefined
  batch: number | undefined
  pending: Map<number, Message>
}

const now = () => performance.now()

const identify = (item: Attempt, input: AppendWrite) => {
  if (item.key !== input.threadId) {
    throw new Error(`Append key mismatch: ${item.key}`)
  }

  item.types = input.events.map(
    (event) => event._tag + ('nested' in event && event.nested ? ':nested' : ''),
  )

  item.requestedRows = input.returnRows === true

  const guard = input.unless

  if (!guard) {
    return
  }

  if ('coordination' in guard) {
    item.guard = 'coordination'
  } else if ('room' in guard) {
    item.guard = 'room'
  } else {
    item.guard = 'waits' in guard ? 'waits' : 'events'
  }
}

const seal = (group: Batch, reason: NonNullable<Batch['close']>) => {
  if (!group.close) {
    group.closedAt = group.dispatched ?? now()
    group.close = reason
  }
}

const split = (group: Batch, full: boolean, duplicate: boolean) => {
  seal(group, full ? 'full' : 'duplicate')

  if (full && duplicate) {
    group.fullAndDuplicate = true
  }
}

const sentMembers = (group: Batch | undefined) => {
  if (!group) {
    throw new Error('Missing append checkout')
  }

  return group.members.filter((item) => item.cancelledAt === undefined)
}

const recordReceipts = (
  group: Batch | undefined,
  response: Extract<WorkerResponse, { _tag: 'Append' }>,
) => {
  for (const [index, item] of sentMembers(group).entries()) {
    const result = response.value[index]

    if (!result) {
      throw new Error('Missing append result')
    }

    if (result._tag === 'Committed') {
      if (result.receipts.length !== item.types?.length) {
        throw new Error('Append receipt count mismatch')
      }

      item.receipts = result.receipts.map(({ sequence, recordedAt }) => [sequence, recordedAt])
      item.rows = result.rows?.length ?? 0
    }

    item.reply = result._tag
  }
}

export const makePoolProbe = (turn: (thread: string) => number | undefined) => {
  const batches: Array<Batch> = []
  const tickets: Array<Ticket> = []
  const pending = new Map<string, number>()
  const occupancy = new Map<string, number>()
  const admissions: Array<Admission> = []
  const leases: Array<Lease> = []
  const messages: Array<Message> = []
  const texts = new Map<string, number>()
  let sequence = 0
  let barriers = 0

  const ticket = (reader: boolean): Ticket => {
    const trace = {
      id: tickets.length + 1,
      reader,
      batch: undefined,
      lease: undefined,
      pending: new Map<number, Message>(),
    }

    tickets.push(trace)

    return trace
  }

  const enqueue = <Member extends object>(queue: string, key: string | Member, waiting: number) => {
    const id = ++sequence
    const depth = occupancy.get(queue) ?? 0

    const item: Attempt = {
      id,
      enqueued: now(),
      key: typeof key === 'string' ? key : id,
      waiting,
      occupancy: depth,
    }

    occupancy.set(queue, depth + 1)

    if (typeof key === 'string') {
      item.thread = key
      item.turn = turn(key)
      item.pendingKey = pending.get(key) ?? 0

      pending.set(key, item.pendingKey + 1)
    }

    return item
  }

  const batch = (queue: string, first: Attempt): Batch => {
    const trace = { index: batches.length, queue, members: [first] }

    batches.push(trace)

    return trace
  }

  const complete = (item: Attempt) => {
    if (item.thread) {
      pending.set(item.thread, (pending.get(item.thread) ?? 0) - 1)
    }
  }

  const joined = (item: Attempt) => {
    item.joined = now()

    if (item.failedAt === undefined) {
      complete(item)
    }
  }

  const failed = (group: Batch) => {
    const failedAt = now()
    const outstanding = sentMembers(group)

    if (group.dispatched === undefined) {
      seal(group, 'failed')

      occupancy.set(group.queue, (occupancy.get(group.queue) ?? 0) - outstanding.length)
    }

    for (const item of outstanding) {
      item.failedAt = failedAt

      complete(item)
    }
  }

  const cancel = (group: Batch, item: Attempt, remaining: number) => {
    if (item.failedAt !== undefined) {
      return
    }

    item.cancelledAt = now()

    group.cancelled = (group.cancelled ?? 0) + 1

    occupancy.set(group.queue, (occupancy.get(group.queue) ?? 0) - 1)

    complete(item)

    if (remaining === 0) {
      seal(group, 'cancelled')
    }
  }

  const barrier = (open: Iterable<{ group: { trace: Batch } }>) => {
    barriers++

    for (const { group } of open) {
      seal(group.trace, 'barrier')
    }
  }

  const dispatch = (group: Batch, worker: unknown, size: number) => {
    group.dispatched = now()
    group.size = size

    seal(group, 'dispatch')

    occupancy.set(group.queue, (occupancy.get(group.queue) ?? 0) - size)

    if (size > 0) {
      const id =
        typeof worker === 'object' && worker && 'probeWorker' in worker && worker.probeWorker

      const owner = typeof id === 'number' && tickets[id - 1]

      if (!owner) {
        throw new Error('Unknown database worker')
      }

      owner.batch = group.index
    }
  }

  const sql = (lookup: Lookup): [number, string | null] => {
    let key = texts.get(lookup.text)

    if (key === undefined) {
      key = texts.size

      texts.set(lookup.text, key)
    }

    const thread = lookup.params.find(
      (param) => typeof param === 'string' && param.startsWith('0b3f7c1e-5a2d-4e8f-9c61-'),
    )

    return [key, typeof thread === 'string' ? thread : null]
  }

  const post = (owner: Ticket, request: WorkerRequest): Message => {
    const trace: Message = {
      id: request.id,
      tag: request._tag,
      worker: owner.id,
      reader: owner.reader,
      lease: owner.lease,
      batch: owner.batch,
      posted: 0,
    }

    if (request._tag === 'Append') {
      const group = sentMembers(owner.batch === undefined ? undefined : batches[owner.batch])

      for (const [index, write] of request.group.entries()) {
        const item = group[index]

        if (!item) {
          throw new Error('Missing append member')
        }

        identify(item, write)
      }
    } else if (request._tag === 'Lookups') {
      trace.sql = request.group.map(sql)
    } else if ('text' in request) {
      trace.sql = [sql(request)]
    }

    owner.batch = undefined

    owner.pending.set(request.id, trace)

    messages.push(trace)

    trace.posted = now()

    return trace
  }

  const ack = (owner: Ticket, response: WorkerResponse) => {
    const at = now()
    const trace = owner.pending.get(response.id)

    if (!trace) {
      throw new Error(`Missing post for worker ${owner.id} id ${response.id}`)
    }

    trace.ack = at
    trace.reply = response._tag

    owner.pending.delete(response.id)

    if (response._tag === 'Append') {
      recordReceipts(trace.batch === undefined ? undefined : batches[trace.batch], response)
    }
  }

  const admission = (
    priority: string,
    policy: string,
    depth: number,
    available: number,
  ): Admission => {
    const trace = { id: admissions.length, priority, policy, depth, available, start: now() }

    admissions.push(trace)

    return trace
  }

  const lease = (reader: boolean, admissionId?: number) => {
    leases.push({ start: now(), reader, admission: admissionId })

    return leases.length - 1
  }

  const acquire = (index: number, owner: Ticket) => {
    const trace = leases[index]

    if (!trace) {
      throw new Error(`Missing database lease ${index}`)
    }

    trace.acquired = now()
    trace.worker = owner.id

    owner.lease = index
  }

  const release = (owner: Ticket) => {
    const trace = owner.lease === undefined ? undefined : leases[owner.lease]

    if (trace) {
      trace.released = now()

      owner.lease = undefined
    }
  }

  const writerOperation = (owner: Ticket, operation: typeof WriterOperation.Service) => {
    const trace = owner.lease === undefined ? undefined : leases[owner.lease]

    if (!trace || trace.reader || trace.worker !== owner.id) {
      throw new Error('Missing SQL writer lease')
    }

    trace.writerOperation = operation
  }

  return {
    ticket,
    enqueue,
    batch,
    split,
    failed,
    cancel,
    joined,
    barrier,
    dispatch,
    post,
    ack,
    admission,
    lease,
    acquire,
    writerOperation,
    release,
    poolSnapshot: () => ({
      workers: tickets.length,
      batches,
      barriers,
      admissions,
      leases,
      messages,
      texts: [...texts.keys()],
    }),
  }
}
