import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Exit, Fiber, Option, Queue, Scope } from 'effect'
import { RpcClient } from 'effect/rpc'
import { MaxOpsBeforeYield } from 'effect/Scheduler'

import { standbySocket } from './standby-socket.ts'

const unavailable = new WorkspaceError({ reason: 'Unavailable' })
const mismatch = new WorkspaceError({ reason: 'EnvironmentMismatch' })

const dialer = Effect.gen(function* () {
  const dialed = yield* Queue.unbounded<Effect.Success<typeof dial>>()
  let count = 0

  const dial = Effect.gen(function* () {
    const hooks = yield* Effect.serviceOption(RpcClient.ConnectionHooks)
    const proof = yield* Deferred.make<void, WorkspaceError>()
    const closed = yield* Deferred.make<void>()

    return {
      name: `socket ${++count}`,
      proof,
      prove: Deferred.succeed(proof, undefined),
      fail: (error: WorkspaceError) => Deferred.fail(proof, error),
      closed: Deferred.await(closed),
      close: Deferred.succeed(closed, undefined),
      isClosed: () => Deferred.isDoneUnsafe(closed),
      drop: Option.match(hooks, {
        onNone: () => Effect.void,
        onSome: ({ onDisconnect }) => onDisconnect,
      }),
    }
  })

  const open = Effect.gen(function* () {
    const socket = yield* dial

    yield* Effect.addFinalizer(() => socket.close)

    yield* Queue.offer(dialed, socket)

    yield* Deferred.await(socket.proof)

    return socket
  })

  return { open, next: Queue.take(dialed), dials: () => count }
})

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.timeout('5 seconds'), Effect.runPromise)

test('a watch uses the prepared socket, and ending it leaves the next one open', () =>
  run(
    Effect.gen(function* () {
      const { open, next } = yield* dialer
      const claim = yield* standbySocket(open)
      const prepared = yield* next

      yield* prepared.prove

      const watch = yield* Scope.make()

      expect((yield* Scope.provide(claim, watch)).name).toBe(prepared.name)

      const following = yield* next

      yield* following.prove

      yield* Scope.close(watch, Exit.void)

      expect([prepared.isClosed(), following.isClosed()]).toEqual([true, false])
      expect((yield* claim).name).toBe(following.name)
    }),
  ))

test('simultaneous watches each take a different socket, oldest first, and leave one in reserve', () =>
  run(
    Effect.gen(function* () {
      const { open, next, dials } = yield* dialer
      const claim = yield* standbySocket(open)
      const a = yield* next
      const first = yield* Effect.forkScoped(claim)
      const b = yield* next
      const second = yield* Effect.forkScoped(claim)
      const c = yield* next

      yield* c.prove

      expect((yield* Fiber.join(first)).name).toBe(c.name)

      yield* a.prove

      expect((yield* Fiber.join(second)).name).toBe(a.name)

      yield* b.prove

      expect((yield* claim).name).toBe(b.name)

      yield* next

      expect(dials()).toBe(4)
    }),
  ))

test('only one of two interleaved watches takes the prepared socket', () =>
  run(
    Effect.gen(function* () {
      const { open, next } = yield* dialer
      const claim = yield* standbySocket(open)
      const prepared = yield* next

      yield* prepared.prove

      yield* Effect.yieldNow

      const watches = yield* Effect.all([claim, claim], { concurrency: 'unbounded' }).pipe(
        Effect.provideService(MaxOpsBeforeYield, 1),
        Effect.forkScoped,
      )

      const following = yield* next

      yield* following.prove

      const used = yield* Fiber.join(watches)

      expect(used.map(({ name }) => name)).toEqual([prepared.name, following.name])
    }),
  ))

test('watches that leave before a proof share the sockets already opening', () =>
  run(
    Effect.gen(function* () {
      const { open, next, dials } = yield* dialer
      const claim = yield* standbySocket(open)
      const a = yield* next
      const abandoned = yield* Effect.forkScoped(Effect.scoped(claim))
      const b = yield* next

      yield* Fiber.interrupt(abandoned)

      for (let index = 0; index < 5; index++) {
        const passing = yield* Effect.forkScoped(Effect.scoped(claim), { startImmediately: true })

        yield* Fiber.interrupt(passing)
      }

      expect(dials()).toBe(2)

      yield* b.prove

      yield* a.closed

      expect(b.isClosed()).toBe(false)
      expect((yield* claim).name).toBe(b.name)
    }),
  ))

test.each(['failed', 'refused', 'dropped'] as const)(
  'a standby that %s before any watch is closed without a retry or an effect on the next watch',
  (outcome) =>
    run(
      Effect.gen(function* () {
        const { open, next, dials } = yield* dialer
        const claim = yield* standbySocket(open)
        const lost = yield* next

        if (outcome === 'dropped') {
          yield* lost.drop

          yield* lost.prove
        } else {
          yield* lost.fail(outcome === 'refused' ? mismatch : unavailable)
        }

        yield* lost.closed

        expect(dials()).toBe(1)

        const watch = yield* Effect.forkScoped(claim)
        const own = yield* next

        yield* next

        yield* own.prove

        expect((yield* Fiber.join(watch)).name).toBe(own.name)
        expect([own.isClosed(), dials()]).toEqual([false, 3])
      }),
    ),
)

test('a prepared standby that drops is closed and never given to a watch', () =>
  run(
    Effect.gen(function* () {
      const { open, next } = yield* dialer
      const claim = yield* standbySocket(open)
      const a = yield* next

      yield* a.prove

      const used = yield* claim
      const b = yield* next

      yield* b.prove

      yield* Effect.yieldNow

      yield* b.drop

      yield* b.closed

      const watch = yield* Effect.forkScoped(claim)
      const c = yield* next

      yield* c.prove

      expect((yield* Fiber.join(watch)).name).toBe(c.name)
      expect(used.isClosed()).toBe(false)
    }),
  ))

test('a late refusal does not reach a watch that already has its socket', () =>
  run(
    Effect.gen(function* () {
      const { open, next, dials } = yield* dialer
      const claim = yield* standbySocket(open)
      const slow = yield* next
      const watch = yield* Effect.forkScoped(claim)
      const winner = yield* next

      yield* winner.prove

      const used = yield* Fiber.join(watch)

      yield* slow.fail(mismatch)

      yield* slow.closed

      expect(used.name).toBe(winner.name)
      expect([used.isClosed(), dials()]).toEqual([false, 2])
    }),
  ))

test('a defect reaches the waiting watch and leaves the next socket in reserve', () =>
  run(
    Effect.gen(function* () {
      const { open, next, dials } = yield* dialer
      const claim = yield* standbySocket(open)
      const broken = yield* next
      const watch = yield* Effect.forkScoped(Effect.exit(claim))
      const following = yield* next

      yield* Deferred.die(broken.proof, 'broken proof')

      expect(yield* Fiber.join(watch)).toEqual(Exit.die('broken proof'))

      yield* broken.closed

      yield* following.prove

      expect((yield* claim).name).toBe(following.name)

      yield* next

      expect(dials()).toBe(3)
    }),
  ))

test('ending the connection closes both the unused and the opening sockets', () =>
  run(
    Effect.gen(function* () {
      const { open, next } = yield* dialer
      const connection = yield* Scope.make()
      const claim = yield* Scope.provide(standbySocket(open), connection)
      const a = yield* next

      yield* Effect.forkScoped(claim)

      const b = yield* next

      yield* a.prove

      yield* Scope.close(connection, Exit.void)

      expect([a.isClosed(), b.isClosed()]).toEqual([true, true])
    }),
  ))

test('ending the connection ends a watch before the socket it uses', () =>
  run(
    Effect.gen(function* () {
      const { open, next } = yield* dialer
      const connection = yield* Scope.make()
      const using = yield* Deferred.make<void>()
      let closedFirst: boolean | undefined

      yield* Effect.gen(function* () {
        const claim = yield* standbySocket(open)

        yield* next

        yield* claim.pipe(
          Effect.tap(() => Deferred.succeed(using, undefined)),
          Effect.flatMap((socket) =>
            Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  closedFirst = socket.isClosed()
                }),
              ),
            ),
          ),
          Effect.scoped,
          Effect.forkScoped,
        )
      }).pipe(Scope.provide(connection))

      yield* (yield* next).prove

      yield* Deferred.await(using)

      yield* Effect.yieldNow

      yield* Scope.close(connection, Exit.void)

      expect(closedFirst).toBe(false)
    }),
  ))
