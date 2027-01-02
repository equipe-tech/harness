import { expect, test } from 'bun:test'

import { commentPlace } from './citation-comment-place.ts'

const box = (left: number, top: number, width: number, height: number) => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
})

const popup = { width: 300, height: 100 }

const base = {
  popup,
  view: { width: 1000, height: 800 },
  timeline: box(200, 50, 800, 600),
  save: { x: 80, y: 20 },
}

const at = (placement: Omit<Parameters<typeof commentPlace>[0], keyof typeof base>) => {
  const { left, top } = commentPlace({ ...base, ...placement })

  return { left, top }
}

test('opens below the last line of the passage, or above all of it when there is no room below', () => {
  expect(
    at({ attached: 'Passage', anchor: box(400, 220, 200, 20), quote: box(300, 200, 400, 40) }),
  ).toEqual({ left: 300, top: 244 })

  expect(
    at({ attached: 'Passage', anchor: box(400, 720, 200, 20), quote: box(300, 660, 400, 80) }),
  ).toEqual({ left: 300, top: 556 })
})

test('Save opens under the pointer only when the editor then clears the passage', () => {
  const clicked = box(600, 400, 0, 0)

  expect(at({ attached: 'Click', anchor: clicked, quote: box(700, 370, 100, 20) })).toEqual({
    left: 380,
    top: 320,
  })

  expect(at({ attached: 'Click', anchor: clicked, quote: box(500, 370, 100, 20) })).toEqual({
    left: 380,
    top: 266,
  })
})

test('an editor pushed sideways by the window edge stays clear of the pointer', () => {
  expect(
    at({ attached: 'Click', anchor: box(980, 400, 0, 0), quote: box(300, 370, 100, 20) }),
  ).toEqual({ left: 695, top: 266 })
})

test('opens above the pencil, and moves past a passage that it would cover', () => {
  const pencil = box(590, 700, 12, 12)

  expect(at({ attached: 'Pencil', anchor: pencil, quote: box(400, 300, 100, 20) })).toEqual({
    left: 302,
    top: 596,
  })

  expect(at({ attached: 'Pencil', anchor: pencil, quote: box(400, 610, 100, 20) })).toEqual({
    left: 302,
    top: 506,
  })

  expect(at({ attached: 'Pencil', anchor: pencil, quote: box(700, 610, 100, 20) })).toEqual({
    left: 302,
    top: 596,
  })

  expect(at({ attached: 'Pencil', anchor: pencil, quote: undefined })).toEqual({
    left: 302,
    top: 596,
  })
})

test('a passage that fills the window leaves the editor at its end and inside the window', () => {
  const { top } = at({
    attached: 'Passage',
    anchor: box(400, 500, 200, 20),
    quote: box(300, -400, 400, 1150),
  })

  expect(top).toBe(524)
})
