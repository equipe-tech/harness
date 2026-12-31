import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Exit, Fiber, Scope } from 'effect'

import { makeThreadAuthority } from './thread-runtime.ts'
import type { ThreadAuthority, ThreadOwner } from './thread-runtime.ts'
import { runScenario } from './thread-starts.fixture.ts'

const id = ThreadId.make('thread')
const other = ThreadId.make('other')

const claim = (authority: ThreadAuthority, thread = id) =>
  authority.withOwnership(thread, () => Effect.void)

const holdRun = Effect.fnUntraced(function* (owner: ThreadOwner) {
  const started = yield* Deferred.make<void>()
  const cleaning = yield* Deferred.make<void>()
  const cleaned = yield* Deferred.make<void>()

  const work = owner.trackRun(
    Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() =>
        Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(cleaned))),
      ),
    ),
  )

  return { work, started, cleaning, cleaned }
})

test('refuses a second owner of a held thread at once and leaves other threads available', () =>
  runScenario(
    Effect.gen(function* () {
      const authority = yield* makeThreadAuthority

      yield* authority.withOwnership(id, () =>
        Effect.gen(function* () {
          const contender = yield* Effect.forkChild(Effect.flip(claim(authority)))

          expect(yield* Fiber.join(contender)).toMatchObject({ threadId: id, reason: 'Busy' })

          expect(yield* Effect.flip(claim(authority))).toMatchObject({
            threadId: id,
            reason: 'Busy',
          })

          expect(yield* authority.withOwnership(other, () => Effect.succeed('free'))).toBe('free')
        }),
      )

      expect(yield* authority.withOwnership(id, () => Effect.succeed('released'))).toBe('released')
    }),
  ))

test('publishes activity only during a tracked run and advances the revision on each change', () =>
  runScenario(
    Effect.gen(function* () {
      const authority = yield* makeThreadAuthority

      const observe = Effect.map(authority.isLive(id), (live) => ({
        live,
        running: [...authority.running],
        revision: authority.revision,
      }))

      const seen = yield* authority.withOwnership(id, (owner) =>
        Effect.all([
          observe,
          owner.trackRun(observe),
          observe,
          Effect.flip(owner.trackRun(Effect.fail('stopped'))),
          owner.trackRun(observe),
        ]),
      )

      expect(seen).toEqual([
        { live: false, running: [], revision: 0 },
        { live: true, running: [id], revision: 1 },
        { live: false, running: [], revision: 2 },
        'stopped',
        { live: true, running: [id], revision: 5 },
      ])

      expect(yield* observe).toEqual({ live: false, running: [], revision: 6 })
    }),
  ))

test('refuses a nested run without ending the activity of the first run', () =>
  runScenario(
    Effect.gen(function* () {
      const authority = yield* makeThreadAuthority

      yield* authority.withOwnership(id, (owner) =>
        owner.trackRun(
          Effect.gen(function* () {
            expect(yield* Effect.flip(owner.trackRun(Effect.void))).toMatchObject({
              threadId: id,
              reason: 'Busy',
            })

            expect(yield* authority.isLive(id)).toBe(true)
            expect(authority.revision).toBe(1)
          }),
        ),
      )
    }),
  ))

test('releases only the thread that fails, throws or is interrupted', () =>
  runScenario(
    Effect.gen(function* () {
      const authority = yield* makeThreadAuthority

      const track = <A, E>(work: Effect.Effect<A, E>) =>
        Effect.exit(authority.withOwnership(other, (owner) => owner.trackRun(work)))

      yield* authority.withOwnership(id, (owner) =>
        owner.trackRun(
          Effect.gen(function* () {
            expect(yield* track(Effect.fail('stopped'))).toEqual(Exit.fail('stopped'))
            expect(yield* track(Effect.die('broken'))).toEqual(Exit.die('broken'))

            const thrown = yield* Effect.exit(
              authority.withOwnership(other, (): Effect.Effect<void> => {
                throw new Error('broken')
              }),
            )

            expect(Exit.hasDies(thrown)).toBe(true)

            const started = yield* Deferred.make<void>()

            const holder = yield* Effect.forkChild(
              track(Effect.andThen(Deferred.succeed(started, undefined), Effect.never)),
            )

            yield* Deferred.await(started)

            expect([...authority.running]).toEqual([id, other])
            expect(yield* Effect.flip(claim(authority, other))).toMatchObject({ reason: 'Busy' })

            yield* Fiber.interrupt(holder)

            expect([...authority.running]).toEqual([id])

            yield* claim(authority, other)

            expect(yield* Effect.flip(claim(authority))).toMatchObject({ reason: 'Busy' })
          }),
        ),
      )

      expect([...authority.running]).toEqual([])
    }),
  ))

test('refuses a late run on a released lease and keeps the activity of the next owner', () =>
  runScenario(
    Effect.gen(function* () {
      const authority = yield* makeThreadAuthority
      const stale = yield* authority.withOwnership(id, Effect.succeed)
      const executed: Array<string> = []
      const late = stale.trackRun(Effect.sync(() => executed.push('late')))

      expect(yield* Effect.flip(late)).toMatchObject({ threadId: id, reason: 'Unavailable' })

      yield* authority.withOwnership(id, (owner) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(late)).toMatchObject({ reason: 'Unavailable' })

          yield* owner.trackRun(
            Effect.gen(function* () {
              expect(yield* Effect.flip(late)).toMatchObject({ reason: 'Unavailable' })
              expect(yield* authority.isLive(id)).toBe(true)
              expect(authority.revision).toBe(1)
            }),
          )
        }),
      )

      expect(executed).toEqual([])
    }),
  ))

test('a detached fiber cannot use the lease or close the authority from a tracked run', () =>
  runScenario(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const authority = yield* Scope.provide(makeThreadAuthority, scope)

      yield* authority
        .withOwnership(id, (owner) =>
          Effect.gen(function* () {
            const detached = yield* Effect.forkDetach(
              owner.trackRun(Scope.close(scope, Exit.void)).pipe(Effect.result),
            )

            expect(yield* Fiber.join(detached)).toMatchObject({
              _tag: 'Failure',
              failure: { threadId: id, reason: 'Unavailable' },
            })

            expect(authority.revision).toBe(0)
            expect(yield* owner.trackRun(authority.isLive(id))).toBe(true)
          }),
        )
        .pipe(Effect.ensuring(Scope.close(scope, Exit.void)))

      expect(yield* authority.isLive(id)).toBe(false)
    }),
  ))

test('closing the scope stops owners after their cleanup and refuses later work', () =>
  runScenario(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const authority = yield* Scope.provide(makeThreadAuthority, scope)
      const survivor = yield* makeThreadAuthority
      const lease = yield* Deferred.make<ThreadOwner>()
      const held = yield* Deferred.make<Effect.Success<ReturnType<typeof holdRun>>>()

      const holder = yield* Effect.forkScoped(
        authority.withOwnership(id, (owner) =>
          Effect.gen(function* () {
            const tracked = yield* holdRun(owner)

            yield* Deferred.succeed(lease, owner)

            yield* Deferred.succeed(held, tracked)

            yield* tracked.work
          }),
        ),
      )

      const { started, cleaning, cleaned } = yield* Deferred.await(held)

      yield* Deferred.await(started)

      const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))

      yield* Deferred.await(cleaning)

      expect(closing.pollUnsafe()).toBeUndefined()
      expect(yield* authority.isLive(id)).toBe(true)
      expect(yield* Effect.flip(claim(authority, other))).toMatchObject({ reason: 'Unavailable' })

      yield* Deferred.succeed(cleaned, undefined)

      yield* Fiber.join(closing)

      expect(Exit.hasInterrupts(yield* Fiber.await(holder))).toBe(true)

      expect([...authority.running]).toEqual([])

      const stale = yield* Deferred.await(lease)

      expect(yield* Effect.flip(stale.trackRun(Effect.void))).toMatchObject({
        reason: 'Unavailable',
      })

      expect(yield* Effect.flip(claim(authority))).toMatchObject({ reason: 'Unavailable' })

      yield* claim(survivor)
    }),
  ))

test('an owner can close the scope and lose the right to start runs', () =>
  runScenario(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const authority = yield* Scope.provide(makeThreadAuthority, scope)

      const refused = yield* authority.withOwnership(id, (owner) =>
        Scope.close(scope, Exit.void).pipe(
          Effect.andThen(Effect.flip(owner.trackRun(Effect.void))),
        ),
      )

      expect(refused).toMatchObject({ threadId: id, reason: 'Unavailable' })
    }),
  ))

test('separate authorities own the same thread independently', () =>
  runScenario(
    Effect.gen(function* () {
      const first = yield* makeThreadAuthority
      const second = yield* makeThreadAuthority

      const observed = yield* first.withOwnership(id, (owner) =>
        owner.trackRun(second.withOwnership(id, () => second.isLive(id))),
      )

      expect(observed).toBe(false)
      expect(second.revision).toBe(0)
    }),
  ))
