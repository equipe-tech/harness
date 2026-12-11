import { describe, expect, test } from 'bun:test'

import { threadInputLength } from '@harness/contracts/workspace-rpc'

import {
  applyEdit,
  caretAt,
  editBetween,
  insertedChips,
  mappedSelection,
  nextStop,
  restoredChips,
  snappedSelection,
  withoutChips,
} from './chip-text.ts'
import type { ChipText } from './chip-text.ts'

const chip = (start: number, end: number, target: string) => ({ start, end, target })

const compare: ChipText<string> = {
  text: 'Compare a.png with b.png now',
  mentions: [chip(8, 13, 'a'), chip(19, 24, 'b')],
}

describe('applyEdit', () => {
  test('moves the chips after an insert and keeps the chips before it', () => {
    expect(applyEdit(compare, caretAt(14), { text: 'and ', mentions: [] })).toEqual({
      value: {
        text: 'Compare a.png and with b.png now',
        mentions: [chip(8, 13, 'a'), chip(23, 28, 'b')],
      },
      caret: 18,
    })
  })

  test('removes a chip whole when a deletion covers part of it', () => {
    expect(applyEdit(compare, { start: 5, end: 10 }).value).toEqual({
      text: 'Compa with b.png now',
      mentions: [chip(11, 16, 'b')],
    })
  })

  test('types after a chip when the caret lands inside it', () => {
    expect(applyEdit(compare, caretAt(10), { text: '!', mentions: [] })).toEqual({
      value: {
        text: 'Compare a.png! with b.png now',
        mentions: [chip(8, 13, 'a'), chip(20, 25, 'b')],
      },
      caret: 14,
    })
  })

  test('places the chips of an insert at the edit', () => {
    expect(
      applyEdit(compare, { start: 0, end: 7 }, { text: 'c.png', mentions: [chip(0, 5, 'c')] })
        .value,
    ).toEqual({
      text: 'c.png a.png with b.png now',
      mentions: [chip(0, 5, 'c'), chip(6, 11, 'a'), chip(17, 22, 'b')],
    })
  })

  test('cuts an insert at the input limit and drops a chip that would not fit whole', () => {
    const full = { text: 'x'.repeat(threadInputLength - 3), mentions: [] }

    expect(applyEdit(full, caretAt(0), { text: 'ab c.png', mentions: [chip(3, 8, 'c')] })).toEqual({
      value: { text: `ab ${full.text}`, mentions: [] },
      caret: 3,
    })
  })

  test('never keeps half of a surrogate pair at the input limit', () => {
    const full = { text: 'x'.repeat(threadInputLength - 1), mentions: [] }

    expect(applyEdit(full, caretAt(0), { text: '😀', mentions: [] }).value.text).toBe(full.text)
  })
})

describe('nextStop', () => {
  test('steps over a chip whole in both directions', () => {
    expect(nextStop(compare, 13, -1)).toBe(8)
    expect(nextStop(compare, 8, 1)).toBe(13)
  })

  test('steps over a joined emoji as one character', () => {
    const family = { text: 'a👨‍👩‍👧b', mentions: [] }

    expect(nextStop(family, 9, -1)).toBe(1)
    expect(nextStop(family, 1, 1)).toBe(9)
  })

  test('stays at the ends of the text', () => {
    expect(nextStop(compare, 0, -1)).toBe(0)
    expect(nextStop(compare, compare.text.length, 1)).toBe(compare.text.length)
  })
})

describe('snappedSelection', () => {
  test('moves a caret out of a chip in the direction it travelled', () => {
    expect(snappedSelection(compare, caretAt(10), caretAt(13))).toEqual(caretAt(8))
    expect(snappedSelection(compare, caretAt(10), caretAt(8))).toEqual(caretAt(13))
    expect(snappedSelection(compare, caretAt(10), undefined)).toEqual(caretAt(13))
  })

  test('widens a selection to cover each chip it touches', () => {
    expect(
      snappedSelection(compare, { start: 10, end: 21, direction: 'forward' }, undefined),
    ).toEqual({ start: 8, end: 24, direction: 'forward' })
  })

  test('shrinks a backward selection across a chip it leaves', () => {
    expect(
      snappedSelection(
        compare,
        { start: 10, end: 14, direction: 'backward' },
        { start: 8, end: 14, direction: 'backward' },
      ),
    ).toEqual({ start: 13, end: 14, direction: 'backward' })
  })
})

describe('insertedChips', () => {
  test('separates the chips from the words around them with one space', () => {
    expect(
      insertedChips({ text: 'Before:after', mentions: [] }, caretAt(7), [
        { label: 'a.png', target: 'a' },
        { label: 'b.png', target: 'b' },
      ]),
    ).toEqual({
      value: {
        text: 'Before: a.png b.png after',
        mentions: [chip(8, 13, 'a'), chip(14, 19, 'b')],
      },
      caret: 20,
    })
  })

  test('adds no space where the text already has one and ends with one at the end', () => {
    expect(
      insertedChips({ text: 'See ', mentions: [] }, caretAt(4), [{ label: 'a.png', target: 'a' }]),
    ).toEqual({
      value: { text: 'See a.png ', mentions: [chip(4, 9, 'a')] },
      caret: 10,
    })
  })

  test('keeps the selected text when no chip fits the input limit', () => {
    const full = { text: `${'x'.repeat(threadInputLength - 2)} y`, mentions: [] }

    expect(
      insertedChips(full, { start: threadInputLength - 1, end: threadInputLength }, [
        { label: 'a.png', target: 'a' },
      ]).value,
    ).toBe(full)
  })
})

describe('restoredChips', () => {
  const current = { text: 'Compare a.png', mentions: [chip(8, 13, 'a')] }

  test('renews each chip that the restored text brings back and keeps the others', () => {
    expect(restoredChips(current, compare, (target) => `${target}-renewed`)).toEqual({
      text: compare.text,
      mentions: [chip(8, 13, 'a'), chip(19, 24, 'b-renewed')],
    })
  })

  test('drops each chip that the restored text brings back when chips cannot be renewed', () => {
    expect(restoredChips(current, compare, () => undefined)).toEqual({
      text: 'Compare a.png with  now',
      mentions: [chip(8, 13, 'a')],
    })
  })

  test('drops only the returning chips that cannot be renewed and keeps the rest', () => {
    const empty = { text: '', mentions: [] }

    expect(
      restoredChips(empty, compare, (target) => (target === 'a' ? undefined : target)),
    ).toEqual({
      text: 'Compare  with b.png now',
      mentions: [chip(14, 19, 'b')],
    })
  })
})

test('withoutChips removes each dropped chip with its text', () => {
  expect(withoutChips(compare, (target) => target === 'a')).toEqual({
    text: 'Compare  with b.png now',
    mentions: [chip(14, 19, 'b')],
  })
})

describe('editBetween', () => {
  const cases: ReadonlyArray<readonly [string, ChipText<string>]> = [
    ['typed text', { ...compare, text: 'Compare a.png with b.png now!' }],
    ['a removed chip', withoutChips(compare, (target) => target === 'b')],
    [
      'a chip that became plain text with the same label',
      { text: compare.text, mentions: [chip(19, 24, 'b')] },
    ],
    [
      'a new chip whose label repeats the text after it',
      applyEdit(compare, caretAt(14), { text: 'b.png ', mentions: [chip(0, 5, 'c')] }).value,
    ],
    ['an empty field', { text: '', mentions: [] }],
  ]

  test.each(cases)('rebuilds %s through applyEdit', (_, after) => {
    const { range, insert } = editBetween(compare, after)

    expect(applyEdit(compare, range, insert).value).toEqual(after)
  })
})

describe('mappedSelection', () => {
  test('puts a caret at the insert after the end of the inserted text', () => {
    const after = applyEdit(compare, caretAt(14), {
      text: 'c.png ',
      mentions: [chip(0, 5, 'c')],
    }).value

    expect(mappedSelection(compare, after, caretAt(14))).toEqual(caretAt(20))
  })

  test('keeps a caret before a change and moves one after it', () => {
    const after = withoutChips(compare, (target) => target === 'a')

    expect(mappedSelection(compare, after, caretAt(3))).toEqual(caretAt(3))
    expect(mappedSelection(compare, after, caretAt(25))).toEqual(caretAt(20))
  })
})
