import { expect, test } from 'bun:test'

import { Effect, Option, Queue, Schedule, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { backdropFrames } from './backdrop-frames.ts'
import { makeDitheredImage } from './dithered-images.ts'

const image = new Blob(['saved'], { type: 'image/jpeg' })
const png = new Blob(['rendered'], { type: 'image/png' })
const dither = { size: 2, strength: 1, contrast: 0.55 }

test('shows the saved image first and pixelates only the rendered replacement', async () => {
  const frames = await backdropFrames(Stream.make({ image, dither }), () =>
    Effect.succeed(png),
  ).pipe(Stream.runCollect, Effect.runPromise)

  expect(frames.map((frame) => [frame.image.type, frame.pixelated])).toEqual([
    ['image/jpeg', false],
    ['image/png', true],
  ])
})

test('keeps the original resolution at zero strength without starting a render', async () => {
  const frames = await backdropFrames(
    Stream.make({ image, dither: { ...dither, strength: 0 } }),
    () => Effect.die('Unexpected render'),
  ).pipe(Stream.runCollect, Effect.runPromise)

  expect(frames).toHaveLength(1)
  expect(frames[0]?.image).toBe(image)
  expect(frames[0]?.pixelated).toBe(false)
})

test('switches to a cached dither level without waiting for the adjustment delay', async () => {
  const draw = makeDitheredImage(() =>
    Object.assign(new EventTarget(), {
      postMessage: (_request: unknown, [reply]: [MessagePort]) => reply.postMessage(png),
      terminate: () => undefined,
    }),
  )

  await Effect.gen(function* () {
    const larger = { ...dither, size: 4 }
    const first = yield* draw(image, dither)
    const second = yield* draw(image, larger)

    const sources = Stream.concat(
      Stream.make({ image, dither }),
      Stream.fromSchedule(Schedule.duration('1 millis')).pipe(Stream.as({ image, dither: larger })),
    )

    const frames = yield* Stream.toQueue(backdropFrames(sources, draw), { capacity: 2 })

    expect(second.type).toBe('image/png')
    expect((yield* Queue.take(frames)).image).toBe(image)
    expect((yield* Queue.take(frames)).image).toBe(first)

    yield* TestClock.adjust('1 millis')

    expect(Option.getOrUndefined(yield* Queue.poll(frames))?.image).toBe(second)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('does not replace or pixelate the saved image when rendering fails', async () => {
  const frames = await backdropFrames(Stream.make({ image, dither }), () =>
    Effect.succeed(image),
  ).pipe(Stream.runCollect, Effect.runPromise)

  expect(frames.map((frame) => frame.pixelated)).toEqual([false])
})
