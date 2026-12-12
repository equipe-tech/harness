import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { makeDitheredImage } from './dithered-images.ts'

const image = new Blob(['original'], { type: 'image/jpeg' })
const settings = { size: 2, strength: 1, contrast: 0.55 }

test('retries the same image on a fresh worker after a startup error', async () => {
  let available = false

  const draw = makeDitheredImage(() => {
    const worker = new EventTarget()
    const loaded = available

    return Object.assign(worker, {
      postMessage: (_request: unknown, [reply]: [MessagePort]) => {
        if (loaded) {
          reply.postMessage(new Blob(['rendered'], { type: 'image/png' }))
        } else {
          queueMicrotask(() => worker.dispatchEvent(new Event('error')))
        }
      },
      terminate: () => {
        available = true
      },
    })
  })

  const first = await Effect.runPromise(draw(image, settings))

  const retry = await Effect.runPromise(draw(image, settings))

  expect(first).toBe(image)
  expect(retry.type).toBe('image/png')
})

test('returning to a cached dither level supplies the existing PNG synchronously', async () => {
  const draw = makeDitheredImage(() =>
    Object.assign(new EventTarget(), {
      postMessage: (_request: unknown, [reply]: [MessagePort]) =>
        reply.postMessage(new Blob(['rendered'], { type: 'image/png' })),
      terminate: () => undefined,
    }),
  )

  const rendered = await Effect.runPromise(draw(image, settings))

  expect(rendered.type).toBe('image/png')
  expect(Effect.runSync(draw(image, { ...settings }, true))).toBe(rendered)
})
