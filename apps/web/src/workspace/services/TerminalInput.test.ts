import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue } from 'effect'

import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { TerminalInput } from './TerminalInput.ts'
import { WorkspaceClient } from './WorkspaceClient.ts'

const requests = workspaceRequests('WriteTerminal')
const target = { id: ThreadId.make('alpha'), terminal: 'first' }

type Reply = Deferred.Deferred<void, WorkspaceError>

const connected = Effect.gen(function* () {
  const writes = yield* Queue.unbounded<{ readonly data: string; readonly reply: Reply }>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        WriteTerminal: ({ data }) =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<void, WorkspaceError>()

            yield* Queue.offer(writes, { data, reply })

            return yield* Deferred.await(reply)
          }),
      }),
    ),
  )

  const context = yield* Layer.build(
    TerminalInput.layer.pipe(Layer.provide(WorkspaceClient.layer), Layer.provide(client)),
  )

  return { writes, input: yield* TerminalInput.pipe(Effect.provideContext(context)) }
})

const lossOf = (input: TerminalInput['Service'], expected: boolean) =>
  Effect.callback<void>((resume) => {
    const stop = input.watchLoss(target, (lost) => {
      if (lost === expected) {
        resume(Effect.void)
      }
    })

    return Effect.sync(stop)
  })

const run = <A, E>(effect: Effect.Effect<A, E, Effect.Services<typeof connected>>) =>
  effect.pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.runPromise)

test('keeps sending in order after the screen that took the input is gone', () =>
  run(
    Effect.gen(function* () {
      const { writes, input } = yield* connected
      const leave = input.watchLoss(target, () => undefined)

      input.send(target, { run: 0, data: 'a'.repeat(8192) + 'b' })

      leave()

      const first = yield* Queue.take(writes)

      input.send(target, { run: 0, data: 'c' })

      expect(first.data).toBe('a'.repeat(8192))

      yield* Deferred.succeed(first.reply, undefined)

      const second = yield* Queue.take(writes)

      yield* Deferred.succeed(second.reply, undefined)

      expect([second.data, (yield* Queue.take(writes)).data]).toEqual(['b', 'c'])
    }),
  ))

test('reports a failed write, never sends it again and accepts later input', () =>
  run(
    Effect.gen(function* () {
      const { writes, input } = yield* connected

      input.send(target, { run: 0, data: 'lost' })

      const failed = yield* Queue.take(writes)

      yield* Deferred.fail(failed.reply, new WorkspaceError({ reason: 'Unavailable' }))

      yield* lossOf(input, true)

      input.send(target, { run: 0, data: 'later' })

      const later = yield* Queue.take(writes)

      expect(later.data).toBe('later')

      yield* Deferred.succeed(later.reply, undefined)

      yield* lossOf(input, false)

      expect(yield* Queue.size(writes)).toBe(0)
    }),
  ))
