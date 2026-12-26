import { expect, test } from 'bun:test'
import { dirname, join, resolve } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { ConfigProvider, Deferred, Effect, Exit, Fiber, FileSystem } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { lostWorkerError } from '../../../../packages/agent-loop/src/database-protocol.ts'
import type { makeQueuedCheckout } from '../../../../packages/agent-loop/src/queued-database-checkout.ts'
import type { hp } from './host-probe.ts'
import { instrument } from './instrument.ts'

const path = 'packages/agent-loop/src/queued-database-checkout.ts'
const source = resolve(import.meta.dir, '../../../..', path)
const start = Effect.forkChild({ startImmediately: true })

type Member = { key: string }

type Queue = { makeQueuedCheckout: typeof makeQueuedCheckout }

type Host = { hp: typeof hp }

const staged = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const directory = join(root, 'write-runtime')
  const queue = join(root, 'checkout.ts')
  const host = join(directory, 'host-probe.ts')

  yield* fs.makeDirectory(directory)

  yield* fs.symlink(resolve(dirname(source), '../node_modules'), join(root, 'node_modules'))

  yield* fs.symlink(
    join(dirname(source), 'database-protocol.ts'),
    join(root, 'database-protocol.ts'),
  )

  for (const file of ['host-probe.ts', 'pool-probe.ts', 'turn-probe.ts']) {
    yield* fs.copyFile(join(import.meta.dir, file), join(directory, file))
  }

  yield* fs.writeFileString(queue, instrument(path, yield* fs.readFileString(source)))

  const { makeQueuedCheckout: make }: Queue = yield* Effect.promise(() => import(queue))
  const { hp: probe }: Host = yield* Effect.promise(() => import(host))

  return { make, probe, directory: join(root, 'raw') }
})

type Fixture = Effect.Success<typeof staged>

const run = <A>(
  cap: number,
  scenario: (session: Fixture) => Effect.Effect<A, SqlError, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const session = yield* staged
    const env = { PHASE3A_RAW: session.directory, PHASE3A_WRITER_CAP: String(cap) }

    yield* session.probe.open.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    )

    return yield* scenario(session)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const replies = (members: ReadonlyArray<Member>) =>
  new Map(members.map((member) => [member, Exit.succeed(member.key)]))

test('the staged append queue applies the configured cap before the writer is available', async () => {
  const result = await run(
    1,
    Effect.fnUntraced(function* ({ make, probe }: Fixture) {
      const scope = yield* Effect.scope
      const ready = Deferred.makeUnsafe<void>()
      const worker = { probeWorker: probe.ticket(false).id }
      const dispatchedKeys: Array<Array<string>> = []

      const queue = make(
        Effect.as(Deferred.await(ready), worker),
        scope,
        (_, members: ReadonlyArray<Member>) => {
          dispatchedKeys.push(members.map(({ key }) => key))

          return Effect.succeed(replies(members))
        },
      )

      const left = yield* start(queue.submit('Append', { key: 'left' }, 'left'))
      const right = yield* start(queue.submit('Append', { key: 'right' }, 'right'))

      yield* Deferred.succeed(ready, undefined)

      yield* Fiber.joinAll([left, right])

      return { dispatchedKeys, batches: probe.poolSnapshot().batches }
    }),
  )

  expect(result.dispatchedKeys).toEqual([['left'], ['right']])

  expect(result.batches.map(({ close, size }) => [close, size])).toEqual([
    ['full', 1],
    ['dispatch', 1],
  ])
})

const write = ({ key }: Member) => ({
  threadId: ThreadId.make(key),
  recordedAt: 7,
  events: [{ _tag: 'RunEnded', runId: RunId.make('run') } as const],
})

const interrupted = Effect.fnUntraced(function* ({ make, probe }: Fixture) {
  const scope = yield* Effect.scope
  const ticket = probe.ticket(false)
  const sent = Deferred.makeUnsafe<void>()
  const reply = Deferred.makeUnsafe<void>()
  let index = 0

  const dispatch = (_: { probeWorker: number }, members: ReadonlyArray<Member>) =>
    Effect.gen(function* () {
      const id = ++index

      probe.post(ticket, { id, _tag: 'Append', group: members.map(write) })

      yield* Deferred.succeed(sent, undefined)

      yield* Deferred.await(reply)

      probe.ack(ticket, {
        id,
        _tag: 'Append',
        value: [
          { _tag: 'Committed', receipts: [{ sequence: ThreadSequence.make(id), recordedAt: 7 }] },
        ],
      })

      return replies(members)
    })

  const queue = make(Effect.succeed({ probeWorker: ticket.id }), scope, dispatch)
  const submit = () => queue.submit('Append', { key: 'left' }, 'left')
  const caller = yield* start(submit())

  yield* Deferred.await(sent)

  const stop = yield* start(Fiber.interrupt(caller))
  const waiting = stop.pollUnsafe() === undefined
  const joinedBeforeReply = probe.poolSnapshot().batches[0]?.members[0]?.joined

  yield* Deferred.succeed(reply, undefined)

  yield* Fiber.join(stop)

  yield* submit()

  return {
    waiting,
    joinedBeforeReply,
    members: probe.poolSnapshot().batches.flatMap(({ members }) => members),
  }
})

test('interrupting a dispatched caller retains its receipt and releases the thread key', async () => {
  const { waiting, joinedBeforeReply, members } = await run(16, interrupted)

  expect(waiting).toBe(true)

  expect(joinedBeforeReply).toBeUndefined()

  expect(members).toMatchObject([
    {
      pendingKey: 0,
      interruptedAt: expect.any(Number),
      joined: expect.any(Number),
      receipts: [[1, 7]],
    },
    { pendingKey: 0, receipts: [[2, 7]] },
  ])

  expect(members[0]).not.toHaveProperty('cancelledAt')
})

const send = (_: { probeWorker: number }, members: ReadonlyArray<Member>) =>
  Effect.succeed(replies(members))

const failed = Effect.fnUntraced(function* ({ make, probe }: Fixture) {
  const scope = yield* Effect.scope
  const lease = Deferred.makeUnsafe<{ probeWorker: number }, SqlError>()

  const queue = make(Deferred.await(lease), scope, send)

  const lookup = (key: string) => start(Effect.exit(queue.submit('Lookups', { key })))

  const left = yield* lookup('left')
  const removed = yield* lookup('removed')
  const right = yield* lookup('right')

  yield* Fiber.interrupt(removed)

  yield* Deferred.fail(lease, lostWorkerError())

  yield* Fiber.joinAll([left, right])

  const retry = make(Effect.succeed({ probeWorker: probe.ticket(true).id }), scope, send)

  yield* retry.submit('Lookups', { key: 'left' })

  return probe.poolSnapshot().batches
})

test('a failed group releases all still-queued lookups without removing a cancelled member twice', async () => {
  const batches = await run(16, failed)

  expect(batches).toMatchObject([
    {
      close: 'failed',
      cancelled: 1,
      members: [
        { failedAt: expect.any(Number) },
        { cancelledAt: expect.any(Number) },
        { failedAt: expect.any(Number) },
      ],
    },
    { size: 1, members: [{ occupancy: 0 }] },
  ])

  expect(batches[0]).not.toHaveProperty('dispatched')
  expect(batches[0]?.members[1]).not.toHaveProperty('failedAt')
})

test('recording requires a new directory inside a private parent', async () => {
  const checks = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const parent = yield* fs.makeTempDirectoryScoped()
    const shared = join(parent, 'shared')
    const existing = join(parent, 'existing')
    const link = join(parent, 'link')

    yield* fs.makeDirectory(existing)

    yield* fs.makeDirectory(shared)

    yield* fs.chmod(shared, 0o777)

    yield* fs.symlink(existing, link)

    const open = Effect.fnUntraced(function* (path: string) {
      const { probe } = yield* staged
      const env = { PHASE3A_RAW: path }

      return yield* probe.open.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        Effect.exit,
        Effect.map(Exit.isSuccess),
      )
    })

    const accepted = yield* Effect.forEach([link, existing, join(shared, 'run')], open)
    const fresh = join(parent, 'fresh')

    return {
      accepted,
      linkedFiles: yield* fs.readDirectory(existing),
      fresh: yield* open(fresh),
      directoryMode: (yield* fs.stat(fresh)).mode & 0o777,
      markerMode: (yield* fs.stat(join(fresh, '.recording'))).mode & 0o777,
    }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(checks).toEqual({
    accepted: [false, false, false],
    linkedFiles: [],
    fresh: true,
    directoryMode: 0o700,
    markerMode: 0o600,
  })
})
