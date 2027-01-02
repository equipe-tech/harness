import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { ImageKey } from './attachment-draft.ts'
import { ChangeStash, stashLimit, StashOperation } from './change-stash.ts'
import { ChipTarget } from './message-draft.ts'
import { stashedDraftPrefix } from './saved-drafts.ts'
import type { StashContent } from './stashed-draft.ts'

const place = { project: '/work/harness', thread: 'writing' }

const written = (text: string): StashContent => ({
  message: { text, mentions: [] },
  images: [],
  place,
})

const change = (operation: typeof StashOperation.Type) => ChangeStash.make({ operation }).effect
const add = (content: StashContent) => change(StashOperation.Add({ content }))
const take = (id: string) => change(StashOperation.Take({ id }))
const read = change(StashOperation.Read())

const inWindow = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const store = Layer.succeed(KeyValueStore.KeyValueStore, yield* KeyValueStore.KeyValueStore)

    return yield* effect.pipe(
      Effect.provide(Layer.fresh(ChangeStash.layer.pipe(Layer.provide(store)))),
    )
  })

const run = <A, E>(effect: Effect.Effect<A, E, KeyValueStore.KeyValueStore>) =>
  effect.pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

const texts = ({ entries }: Effect.Success<typeof read>) =>
  entries.map(({ message }) => message.text)

test('another window lists the newest draft first with its mentions, place and image bytes', () =>
  run(
    Effect.gen(function* () {
      const bytes = new Uint8Array([137, 80, 78, 71])
      const key = ImageKey.make('pasted')
      const file = new File([bytes], 'shot.png', { type: 'image/png' })
      const plan = ChipTarget.Thread({ thread: ThreadId.make('plan') })

      const message = {
        text: '  Compare shot.png with @Plan',
        mentions: [
          { start: 10, end: 18, target: ChipTarget.Image({ key, file }) },
          { start: 24, end: 29, target: plan },
        ],
      }

      yield* inWindow(add(written('First')))

      yield* inWindow(add({ message, images: [{ key, file }], place }))

      const listed = yield* inWindow(read)

      expect(texts(listed)).toEqual(['  Compare shot.png with @Plan', 'First'])

      const draft = listed.entries[0]!
      const restored = draft.images[0]!.file

      expect(draft.place).toEqual(place)

      expect(draft.message.mentions).toEqual([
        { start: 10, end: 18, target: ChipTarget.Image({ key, file: restored }) },
        { start: 24, end: 29, target: plan },
      ])

      expect([restored.name, restored.type]).toEqual(['shot.png', 'image/png'])

      expect(new Uint8Array(yield* Effect.promise(() => restored.arrayBuffer()))).toEqual(bytes)
    }),
  ))

test('gives a draft to one window only and keeps what the other window stashed', () =>
  run(
    Effect.gen(function* () {
      const { entries } = yield* inWindow(add(written('Shared')))
      const id = entries[0]!.id

      yield* inWindow(
        Effect.gen(function* () {
          yield* read

          yield* inWindow(add(written('Elsewhere')))

          const first = yield* take(id)
          const second = yield* inWindow(take(id))

          expect([first.taken?.message.text, second.taken]).toEqual(['Shared', null])

          expect([texts(first), texts(yield* read)]).toEqual([['Elsewhere'], ['Elsewhere']])
        }),
      )
    }),
  ))

test('refuses a draft beyond the limit without dropping an older one', () =>
  run(
    inWindow(
      Effect.gen(function* () {
        yield* Effect.forEach(Array.from({ length: stashLimit }), (_, index) =>
          add(written(`Draft ${index}`)),
        )

        expect(yield* Effect.flip(add(written('One more')))).toBe('Full')

        const kept = texts(yield* read)

        expect([kept.length, kept.at(0), kept.at(-1)]).toEqual([100, 'Draft 99', 'Draft 0'])
      }),
    ),
  ))

test('reports a store that rejects the write and an image it cannot shrink, and stores neither', () =>
  run(
    Effect.gen(function* () {
      const memory = yield* KeyValueStore.KeyValueStore

      const full = {
        ...memory,
        set: () =>
          Effect.fail(new KeyValueStore.KeyValueStoreError({ method: 'set', message: 'Full' })),
      }

      expect(
        yield* inWindow(add(written('Unsaved'))).pipe(
          Effect.provideService(KeyValueStore.KeyValueStore, full),
          Effect.flip,
        ),
      ).toBe('Unsaved')

      const image = {
        key: ImageKey.make('broken'),
        file: new File([new Uint8Array(1_500_000)], 'broken.png', { type: 'image/png' }),
      }

      expect(yield* Effect.flip(inWindow(add({ ...written('With image'), images: [image] })))).toBe(
        'ImageUnreadable',
      )

      expect(yield* memory.keys).toEqual([])
    }),
  ))

test('skips a stored draft that no longer decodes and leaves it in storage', () =>
  run(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore

      yield* store.set(`${stashedDraftPrefix}newer`, '{"version":9}')

      yield* inWindow(add(written('Readable')))

      expect(texts(yield* inWindow(read))).toEqual(['Readable'])

      expect(yield* store.get(`${stashedDraftPrefix}newer`)).toBe('{"version":9}')
    }),
  ))
