import { expect, test } from 'bun:test'

import { Effect, Stream } from 'effect'
import type { Toaster, ToastRequest } from 'effect/ui/kit'

import { windowAlert, windowToasts } from './window-toasts.ts'

const key = 'thread:Waiting:4:shared'
const local = 'environment:["local","thread:Waiting:4:shared"]'
const studio = 'environment:["studio","thread:Waiting:4:shared"]'

const first = (toaster: Toaster['Service'], count: number) =>
  toaster.requests.pipe(Stream.take(count), Stream.runCollect)

const run = <A>(effect: Effect.Effect<A>) =>
  effect.pipe(Effect.timeout('30 seconds'), Effect.runPromise)

test('a new window owner receives the open toasts of every environment, apart from closed ones', () =>
  run(
    Effect.gen(function* () {
      const open = yield* windowToasts
      const own = open('local')
      const other = open('studio')

      yield* own.add({ id: key, title: 'Local question' })

      yield* other.add({ id: key, title: 'Studio question' })

      yield* other.update({ id: key, description: 'Which column?' })

      expect(yield* first(own, 2)).toEqual([
        { _tag: 'RequestedAdd', toast: { id: local, title: 'Local question' } },
        {
          _tag: 'RequestedAdd',
          toast: { id: studio, title: 'Studio question', description: 'Which column?' },
        },
      ])

      yield* own.close(key)

      yield* own.update({ id: key, title: 'Late reply' })

      expect(yield* first(other, 1)).toEqual([
        {
          _tag: 'RequestedAdd',
          toast: { id: studio, title: 'Studio question', description: 'Which column?' },
        },
      ])
    }),
  ))

test('an open window sees later changes and the close of only the addressed environment', () =>
  run(
    Effect.gen(function* () {
      const open = yield* windowToasts
      const own = open('local')
      const other = open('studio')

      yield* own.add({ id: key, title: 'Local question' })

      yield* other.add({ id: key, title: 'Studio question' })

      const seen: Array<ToastRequest> = []

      yield* own.requests.pipe(
        Stream.take(4),
        Stream.runForEach((request) =>
          Effect.gen(function* () {
            seen.push(request)

            if (seen.length === 2) {
              yield* other.update({ id: key, title: 'Studio detail' })
            }

            if (seen.length === 3) {
              yield* other.close(key)
            }
          }),
        ),
      )

      expect(seen.slice(2)).toEqual([
        { _tag: 'RequestedUpdate', id: studio, title: 'Studio detail' },
        { _tag: 'RequestedClose', id: studio },
      ])
    }),
  ))

test('reads only addresses that name an environment and a key', () => {
  expect(
    [studio, key, 'environment:', 'environment:["studio"]'].map(
      (address) => windowAlert(address)._tag,
    ),
  ).toEqual(['Some', 'None', 'None', 'None'])
})
