import { expect, test } from 'bun:test'

import { Effect, Stream } from 'effect'

import { backdropFrames } from './backdrop-frames.ts'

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

test('does not replace or pixelate the saved image when rendering fails', async () => {
  const frames = await backdropFrames(Stream.make({ image, dither }), () =>
    Effect.succeed(image),
  ).pipe(Stream.runCollect, Effect.runPromise)

  expect(frames.map((frame) => frame.pixelated)).toEqual([false])
})
