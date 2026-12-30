import { expect, test } from 'bun:test'

import { redirectsKey, takesFocusOnOpen, takesFocusOnReturn } from './composer-focus.ts'
import type { FocusSpot, KeyPress } from './composer-focus.ts'

const press = (key: string, changes: Partial<KeyPress> = {}): KeyPress => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  defaultPrevented: false,
  ...changes,
})

const spots: ReadonlyArray<FocusSpot> = ['Composer', 'Free', 'Control', 'Field', 'Overlay']

test('moves a printed character or a paste to the composer only from a free spot', () => {
  expect(spots.map((spot) => redirectsKey(press('a'), spot))).toEqual([
    false,
    true,
    false,
    false,
    false,
  ])

  expect(
    ['a', 'Z', '7', '?', ' ', 'é', '😀'].map((key) => redirectsKey(press(key), 'Free')),
  ).toEqual([true, true, true, true, true, true, true])

  expect(
    [press('v', { metaKey: true }), press('V', { ctrlKey: true })].map((pasted) =>
      redirectsKey(pasted, 'Free'),
    ),
  ).toEqual([true, true])
})

test('leaves focus on a conversation opened by an advance and still redirects typing from it', () => {
  expect([
    takesFocusOnOpen('Arrival'),
    takesFocusOnReturn('Arrival', false),
    redirectsKey(press('a'), 'Arrival'),
  ]).toEqual([false, false, true])
})

test('leaves shortcuts, named keys, composition, and handled keys where they are', () => {
  expect(
    [
      press('k', { metaKey: true }),
      press('a', { ctrlKey: true }),
      press('a', { altKey: true }),
      press('v', { metaKey: true, ctrlKey: true }),
      press('v', { metaKey: true, altKey: true }),
      press('Enter'),
      press('Escape'),
      press('ArrowUp', { altKey: true }),
      press('Tab'),
      press('Dead'),
      press('Process'),
      press('a', { isComposing: true }),
      press('1', { defaultPrevented: true }),
    ].map((ignored) => redirectsKey(ignored, 'Free')),
  ).toEqual([
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
  ])
})

test('takes focus on open unless another field or an overlay holds it', () => {
  expect(spots.map((spot) => takesFocusOnOpen(spot))).toEqual([true, true, true, false, false])
})

test('the room takes initial focus only from a free spot', () => {
  expect(spots.map((spot) => takesFocusOnOpen(spot, true))).toEqual([
    false,
    true,
    false,
    false,
    false,
  ])
})

test('takes focus back with the window unless the user selects text or works elsewhere', () => {
  expect(spots.map((spot) => takesFocusOnReturn(spot, false))).toEqual([
    false,
    true,
    true,
    false,
    false,
  ])

  expect(spots.map((spot) => takesFocusOnReturn(spot, true))).toEqual([
    false,
    false,
    false,
    false,
    false,
  ])
})

test('leaves the caret and focus alone while the composer is hidden', () => {
  expect([
    takesFocusOnOpen('Hidden'),
    takesFocusOnReturn('Hidden', false),
    redirectsKey(press('a'), 'Hidden'),
  ]).toEqual([false, false, false])
})
