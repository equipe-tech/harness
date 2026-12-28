import { expect, test } from 'bun:test'

import { ReaderPriority } from '@harness/agent-loop/thread-database'
import { Deferred, Effect, Fiber } from 'effect'

import { makeWorkspaceJournalReads } from './workspace-journal-reads.ts'

test('concurrent resumes share only identical journal intervals and excess reads fall back without queuing', () =>
  Effect.gen(function* () {
    const from = { epoch: 'a'.repeat(32), sequence: 1 }
    const to = { ...from, sequence: 3 }
    const batch = { cursor: to, changes: [{ kind: 'Thread', id: 'one' }] } as const
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const transactions: Array<Effect.Success<typeof ReaderPriority>> = []

    const read = yield* makeWorkspaceJournalReads(() =>
      Effect.gen(function* () {
        transactions.push(yield* ReaderPriority)

        yield* Deferred.succeed(started, undefined)

        yield* Deferred.await(release)

        return batch
      }),
    )

    const first = yield* Effect.forkChild(read(from, to))

    yield* Deferred.await(started)

    expect(yield* read({ ...from, sequence: 2 }, to)).toBeNull()
    expect(yield* read(from, { ...to, sequence: 4 })).toBeNull()

    const second = yield* Effect.forkChild(read({ ...from }, { ...to }), { startImmediately: true })

    yield* Fiber.interrupt(first)

    yield* Deferred.succeed(release, undefined)

    expect(yield* Fiber.join(second)).toEqual(batch)
    expect(transactions).toEqual(['Workspace'])

    expect(yield* read(from, to)).toEqual(batch)
    expect(transactions).toEqual(['Workspace', 'Workspace'])
  }).pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.runPromise))
