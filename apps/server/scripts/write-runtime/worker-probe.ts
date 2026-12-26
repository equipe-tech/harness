import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

type Span = [number, number]

type Statement = 'guard' | 'maxSequence' | 'savepoint' | 'rollback' | 'release' | 'cell'

type Member = {
  thread: string
  start: number
  stop?: number
  maxBefore?: number
  inserts: Array<number>
  insertSpans: Array<Span>
} & Partial<Record<Statement, number> & Record<`${Statement}Span`, Span>>

type Request = {
  id: number
  tag: string
  received: number
  started: number
  finished?: number
  retried?: number
  prepare?: number
  prepareSpan?: Span
  begin?: number
  begun?: number
  commit?: number
  committed?: number
  rollbackSpan?: Span
  members?: Array<Member>
  sqlSpans: Array<Span>
}

type Identity = { worker: number; hostOrigin: number; directory: string }

const requests: Array<Request> = []
const arrivals = new Map<number, number>()
const origin = performance.timeOrigin
let identity: Identity
let offset: number
let current: Request
let member: Member

const now = () => performance.now() + offset

const init = (info: Identity) => {
  identity = info

  offset = origin - info.hostOrigin
}

const arrive = (id: number) => {
  arrivals.set(id, performance.now())
}

const start = (id: number, tag: string) => {
  const started = now()
  const local = arrivals.get(id)

  if (local === undefined) {
    throw new Error(`Worker ${identity.worker} missing arrival ${id}`)
  }

  arrivals.delete(id)

  current = { id, tag, received: local + offset, started, sqlSpans: [] }

  requests.push(current)
}

const flush = async () => {
  const { worker, directory } = identity
  const output = { worker, origin, offset, requests }

  const path = join(directory, `worker-${worker}.json`)

  await FileSystem.FileSystem.use((fs) =>
    fs.writeFileString(path, JSON.stringify(output), { flag: 'wx', mode: 0o600 }),
  ).pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise)
}

const sql = <A>(run: () => A): A => {
  const from = now()

  try {
    return run()
  } finally {
    current.sqlSpans.push([from, now()])
  }
}

const prepare = <A>(run: () => A) => {
  const from = now()
  const result = run()
  const end = now()

  current.prepareSpan = [from, end]
  current.prepare = end - from
  current.members = []

  return result
}

const save = <A>(thread: string, run: () => A) => {
  member = { thread, start: now(), inserts: [], insertSpans: [] }

  current.members?.push(member)

  try {
    return run()
  } finally {
    member.stop = now()
  }
}

const statement = <A>(name: Statement | 'insert', run: () => A) => {
  const from = now()

  try {
    return run()
  } finally {
    const end = now()

    if (name === 'insert') {
      member.inserts.push(end - from)

      member.insertSpans.push([from, end])
    } else {
      member[name] = end - from
      member[`${name}Span`] = [from, end]
    }
  }
}

const commit = (run: () => void) => {
  current.commit = now()

  run()

  current.committed = now()
}

const rollback = (run: () => void) => {
  const from = now()

  try {
    run()
  } finally {
    current.rollbackSpan = [from, now()]
  }
}

export const wp = {
  init,
  arrive,
  start,
  flush,
  sql,
  prepare,
  save,
  statement,
  commit,
  rollback,
  finish: () => {
    current.finished = now()
  },
  retry: () => {
    current.retried = (current.retried ?? 0) + 1
  },
  begin: () => {
    current.begin = now()
  },
  begun: () => {
    current.begun = now()

    if (current.tag === 'Query' && current.begin !== undefined) {
      current.sqlSpans.push([current.begin, current.begun])
    }
  },
  maxBefore: (sequence: number) => {
    member.maxBefore = sequence
  },
}
