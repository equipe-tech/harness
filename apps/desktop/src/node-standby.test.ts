import { expect, test } from 'bun:test'

import { Context, Deferred, Effect, Fiber, Stream } from 'effect'

import { connect, id, node } from '../../server/src/environment-node.fixture.ts'
import { run } from '../../server/src/scenario.test-utils.ts'
import { WorkspaceLive } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { nodeWatch } from './node-rpc.ts'
import { proofGate } from './proof-gate.fixture.ts'

const standbyNode = Effect.gen(function* () {
  const { target } = yield* node('Standby', crypto.getRandomValues(new Uint8Array(32)))
  const gate = yield* proofGate(target.origin)
  const { context } = yield* connect(target, undefined, gate.origin)
  const openThread = yield* Context.get(context, WorkspaceLive).standby

  const open = Effect.gen(function* () {
    const shown = yield* Deferred.make<unknown>()

    const watch = yield* nodeWatch(
      { _tag: 'Request', id: 1, tag: 'WatchThread', payload: { id } },
      openThread,
    ).pipe(
      Stream.runForEach((frame) => Deferred.succeed(shown, frame)),
      Effect.provideContext(context),
      Effect.forkScoped,
    )

    return { shown: Deferred.await(shown), failure: Effect.flip(Fiber.join(watch)), watch }
  })

  return { gate, open, used: () => gate.sent().filter((frame) => frame.includes('WatchThread')) }
})

const detail = { _tag: 'Detail', thread: { id } }

test('a socket proves the node first and carries the session only once a thread uses it', () =>
  run(
    Effect.gen(function* () {
      const { gate, open } = yield* standbyNode
      const standby = yield* gate.next

      yield* standby.answer('Proven')

      const { shown } = yield* open

      expect(yield* shown).toMatchObject(detail)
      expect(standby.sent[0]).toContain('ProveEnvironment')
      expect(standby.sent[0]).not.toContain('Bearer')
      expect(standby.sent[1]).toContain('Bearer')

      const following = yield* gate.next

      expect(following.sent.join('')).not.toMatch(/Bearer|WatchThread/u)
    }),
  ))

test('a thread opens on the next socket while the earlier proof has no answer', () =>
  run(
    Effect.gen(function* () {
      const { gate, open, used } = yield* standbyNode
      const silent = yield* gate.next
      const first = yield* open
      const following = yield* gate.next

      yield* following.answer('Proven')

      expect(yield* first.shown).toMatchObject(detail)
      expect([gate.dials(), used().length]).toEqual([2, 1])
      expect(silent.sent.join('')).not.toMatch(/Bearer|WatchThread/u)

      yield* silent.answer('Proven')

      const second = yield* open

      expect(yield* second.shown).toMatchObject(detail)
      expect(silent.sent.join('')).toContain('WatchThread')
      expect(used()).toHaveLength(2)
    }),
  ))

test('a failed proof closes its socket at once and the thread continues on the next one', () =>
  run(
    Effect.gen(function* () {
      const { gate, open, used } = yield* standbyNode
      const failed = yield* gate.next
      const { shown } = yield* open
      const following = yield* gate.next

      yield* failed.answer('Unavailable')

      yield* following.answer('Proven')

      expect(yield* shown).toMatchObject(detail)

      yield* failed.closed

      expect(following.isClosed()).toBe(false)
      expect([gate.dials(), used().length]).toEqual([2, 1])
    }),
  ))

test.each([
  ['Mismatch', 'EnvironmentMismatch'],
  ['Outdated', 'ServerOutdated'],
] as const)('a thread that waits on a proof receives its %s refusal', (answer, reason) =>
  run(
    Effect.gen(function* () {
      const { gate, open } = yield* standbyNode
      const refused = yield* gate.next
      const { failure } = yield* open

      yield* gate.next

      yield* refused.answer(answer)

      expect((yield* failure).reason).toBe(reason)

      yield* refused.closed

      expect(gate.dials()).toBe(2)
      expect(gate.sent().join('')).not.toMatch(/Bearer|WatchThread/u)
    }),
  ),
)

test('a thread fails as unavailable when neither socket can prove the node', () =>
  run(
    Effect.gen(function* () {
      const { gate, open } = yield* standbyNode
      const standby = yield* gate.next
      const { failure } = yield* open
      const following = yield* gate.next

      yield* standby.answer('Unavailable')

      yield* following.answer('Unavailable')

      expect((yield* failure).reason).toBe('Unavailable')

      yield* Effect.all([standby.closed, following.closed])

      expect(gate.dials()).toBe(2)
      expect(gate.sent().join('')).not.toMatch(/Bearer|WatchThread/u)
    }),
  ))
