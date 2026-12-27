import { describe, expect, test } from 'bun:test'

import { threadInputLength } from '@harness/contracts/workspace-rpc'

import type { ChipText } from './chip-text.ts'
import {
  closedTrigger,
  dismissedTrigger,
  foundTrigger,
  nextTrigger,
  Trigger,
  withoutTriggerText,
  withTriggerChip,
} from './composer-trigger.ts'

const plain = (text: string): ChipText<string> => ({ text, mentions: [] })

const at = (offset: number) => ({ start: offset, end: offset })

const open = (start: number, query: string, active: string | null = null) =>
  Trigger.Open({ character: '/', start, query, active })

describe('foundTrigger', () => {
  test('opens at the start of the text and after whitespace, with the query up to the caret', () => {
    expect([
      foundTrigger(plain('/'), at(1)),
      foundTrigger(plain('Fix it /mo'), at(10)),
      foundTrigger(plain('Fix it\n/st'), at(10)),
      foundTrigger(plain('Then /model the rest'), at(8)),
    ]).toEqual([
      { character: '/', start: 0, query: '' },
      { character: '/', start: 7, query: 'mo' },
      { character: '/', start: 7, query: 'st' },
      { character: '/', start: 5, query: 'mo' },
    ])
  })

  test('opens an @ the same way and stays closed inside an address', () => {
    expect([
      foundTrigger(plain('Read @src/quo'), at(13)),
      foundTrigger(plain('mail me@host'), at(12)),
    ]).toEqual([{ character: '@', start: 5, query: 'src/quo' }, undefined])
  })

  test('opens a $ at the start of a word and stays closed on an amount or inside a word', () => {
    expect([
      foundTrigger(plain('$'), at(1)),
      foundTrigger(plain('Use $tes'), at(8)),
      foundTrigger(plain('$100'), at(4)),
      foundTrigger(plain('Costs $5k'), at(9)),
      foundTrigger(plain('a$b'), at(3)),
    ]).toEqual([
      { character: '$', start: 0, query: '' },
      { character: '$', start: 4, query: 'tes' },
      undefined,
      undefined,
      undefined,
    ])
  })

  test('keeps a $ closed on the whole amount, even with the caret inside it', () => {
    expect([
      foundTrigger(plain('$100'), at(1)),
      foundTrigger(plain('Pay $100 now'), at(5)),
      foundTrigger(plain('Pay $100 now'), at(6)),
      foundTrigger(plain('$1,200.50'), at(9)),
      foundTrigger(plain('It costs $3.'), at(12)),
      foundTrigger(plain('"Budget $100"'), at(12)),
      foundTrigger(plain('“Budget $100”'), at(12)),
      foundTrigger(plain("'Budget $100'"), at(12)),
    ]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })

  test('decides a long pasted $ word in linear time', () => {
    const pasted = `$1${'.'.repeat(50_000)}x`
    const started = performance.now()
    const found = foundTrigger(plain(pasted), at(pasted.length))

    expect([found?.character, performance.now() - started < 500]).toEqual(['$', true])
  })

  test('opens a $ on a skill name that starts with a digit', () => {
    expect([
      foundTrigger(plain('$3d'), at(3)),
      foundTrigger(plain('Use $3d-print'), at(13)),
      foundTrigger(plain('$3d'), at(1)),
    ]).toEqual([
      { character: '$', start: 0, query: '3d' },
      { character: '$', start: 4, query: '3d-print' },
      { character: '$', start: 0, query: '' },
    ])
  })

  test('stays closed inside a word, after a space past the query, over a selection, and without focus', () => {
    expect([
      foundTrigger(plain('and/or'), at(6)),
      foundTrigger(plain('path/'), at(5)),
      foundTrigger(plain('/stop now'), at(9)),
      foundTrigger(plain('/stop'), { start: 1, end: 5 }),
      foundTrigger(plain('/stop'), null),
    ]).toEqual([undefined, undefined, undefined, undefined, undefined])
  })

  test('stays closed inside or right after a chip', () => {
    const spaced: ChipText<string> = { text: 'a /b', mentions: [{ start: 0, end: 2, target: 'a' }] }
    const named: ChipText<string> = { text: 'x /b', mentions: [{ start: 2, end: 4, target: 'b' }] }

    expect([foundTrigger(spaced, at(4)), foundTrigger(named, at(4))]).toEqual([
      undefined,
      undefined,
    ])
  })
})

describe('nextTrigger', () => {
  const file = Trigger.Open({ character: '@', start: 0, query: 'Meu', active: 'file:Meu.ts' })

  test('keeps spaces only in an active @ query and resets the highlighted row', () => {
    const space = nextTrigger(file, plain('@Meu '), at(5), plain('@Meu'))
    const path = nextTrigger(space, plain('@Meu Novo Arquivo.ts'), at(20), plain('@Meu '))

    expect([space, path, nextTrigger(closedTrigger, plain('@Meu texto'), at(10))]).toEqual([
      { _tag: 'Open', character: '@', start: 0, query: 'Meu ', active: null },
      { _tag: 'Open', character: '@', start: 0, query: 'Meu Novo Arquivo.ts', active: null },
      closedTrigger,
    ])
  })

  test('keeps Escape in effect through spaces and backspacing until the next trigger', () => {
    const dismissed = dismissedTrigger(nextTrigger(file, plain('@Meu Arq'), at(8), plain('@Meu')))
    const typing = nextTrigger(dismissed, plain('@Meu Arqu'), at(9), plain('@Meu Arq'))
    const back = nextTrigger(typing, plain('@Meu'), at(4), plain('@Meu Arqu'))

    expect([typing, back, nextTrigger(back, plain('@Meu @a'), at(7), plain('@Meu'))]).toEqual([
      { _tag: 'Dismissed', start: 0, length: 9 },
      { _tag: 'Dismissed', start: 0, length: 4 },
      { _tag: 'Open', character: '@', start: 5, query: 'a', active: null },
    ])
  })

  test('stops a spaced query at chips, other triggers, line breaks and selections', () => {
    const before = plain('@Meu A')
    const path = nextTrigger(file, before, at(6), plain('@Meu'))
    const chipped = { text: '@Meu A b', mentions: [{ start: 5, end: 6, target: 'a' }] }

    expect([
      path,
      nextTrigger(path, chipped, at(8), before),
      nextTrigger(path, plain('@Meu A /mo'), at(10), before),
      nextTrigger(path, plain('@Meu A $te'), at(10), before),
      nextTrigger(path, plain('@Meu A $10'), at(10), before),
      nextTrigger(path, plain('@Meu A /mo x'), at(12), before),
      nextTrigger(path, plain('@Meu A\nb'), at(8), before),
      nextTrigger(path, plain('@Meu A\tb'), at(8), before),
      nextTrigger(path, before, { start: 5, end: 6 }, 'Move'),
      nextTrigger(path, before, null, 'Move'),
    ]).toEqual([
      { _tag: 'Open', character: '@', start: 0, query: 'Meu A', active: null },
      closedTrigger,
      open(7, 'mo'),
      { _tag: 'Open', character: '$', start: 7, query: 'te', active: null },
      closedTrigger,
      closedTrigger,
      closedTrigger,
      closedTrigger,
      { _tag: 'Selecting', start: 0, length: 6 },
      closedTrigger,
    ])
  })

  test('searches up to the caret but replaces the typed path, not adjacent prose or chips', () => {
    const message = {
      text: '@Meu Arq now @b',
      mentions: [{ start: 13, end: 15, target: 'b' }],
    }

    const path = nextTrigger(file, message, at(8), plain('@Meu now @b'))
    const left = nextTrigger(path, message, at(4), 'Move')
    const right = nextTrigger(left, message, at(6), 'Move')

    expect(right).toMatchObject({ _tag: 'Open', query: 'Meu A' })
    expect(nextTrigger(right, message, at(12), 'Move')).toEqual(closedTrigger)

    expect(
      left._tag === 'Open' &&
        withTriggerChip(message, left, { label: '@Meu Arquivo.ts', target: 'a' }),
    ).toEqual({
      text: '@Meu Arquivo.ts now @b',
      mentions: [
        { start: 0, end: 15, target: 'a' },
        { start: 20, end: 22, target: 'b' },
      ],
    })
  })

  test('keeps the following word when typing a path in front of existing prose', () => {
    const before = plain('@Meu now')
    const space = nextTrigger(file, before, at(5), plain('@Meunow'))
    const message = plain('@Meu Arqnow')
    const path = nextTrigger(space, message, at(8), before)
    const left = nextTrigger(path, message, at(6), 'Move')
    const edited = plain('@Meu Aqnow')
    const deleted = nextTrigger(left, edited, at(6), message)
    const chip = { label: '@Meu Arquivo.ts', target: 'a' }
    const picked = { text: '@Meu Arquivo.ts now', mentions: [{ start: 0, end: 15, target: 'a' }] }

    expect([
      space._tag === 'Open' && withTriggerChip(before, space, chip),
      path._tag === 'Open' && withTriggerChip(message, path, chip),
      deleted._tag === 'Open' && withTriggerChip(edited, deleted, chip),
    ]).toEqual([picked, picked, picked])
  })

  test('replaces the existing word tail when a space splits a mention', () => {
    const before = plain('@MeuArq now')
    const opened = nextTrigger(closedTrigger, before, at(5), 'Move')
    const moved = nextTrigger(opened, before, at(4), 'Move')
    const after = plain('@Meu Arq now')
    const split = nextTrigger(moved, after, at(5), before)

    expect(
      split._tag === 'Open' &&
        withTriggerChip(after, split, { label: '@Meu Arquivo.ts', target: 'a' }),
    ).toEqual({
      text: '@Meu Arquivo.ts now',
      mentions: [{ start: 0, end: 15, target: 'a' }],
    })
  })

  test('keeps following prose outside the path after deleting its last space', () => {
    const before = plain('@Meu Arqnow')
    const path = nextTrigger(file, before, at(8), plain('@Meunow'))
    const moved = nextTrigger(path, before, at(4), 'Move')
    const after = plain('@MeuArqnow')
    const joined = nextTrigger(moved, after, at(4), before)

    expect(
      joined._tag === 'Open' && withTriggerChip(after, joined, { label: '@Meu.ts', target: 'a' }),
    ).toEqual({ text: '@Meu.ts now', mentions: [{ start: 0, end: 7, target: 'a' }] })

    expect(nextTrigger(joined, after, at(10), 'Move')).toEqual(closedTrigger)
  })

  test('does not absorb a drop into the prose after the active path', () => {
    const before = plain('@Meu Arq now')
    const path = nextTrigger(file, before, at(8), plain('@Meu now'))

    expect(nextTrigger(path, plain('@Meu Arq now!'), at(13), before)).toEqual(closedTrigger)
    expect(nextTrigger(path, plain('@Meu Arq now /mo'), at(16), before)).toEqual(open(13, 'mo'))
  })

  test('clears dismissal when the caret leaves the mention and reopens on return', () => {
    const message = plain('@Meu now')
    const outside = nextTrigger(dismissedTrigger(file), message, at(8), 'Move')

    expect(nextTrigger(outside, message, at(4), 'Move')).toEqual({
      _tag: 'Open',
      character: '@',
      start: 0,
      query: 'Meu',
      active: null,
    })
  })

  test('resumes the spaced query after collapsing or replacing a selection inside it', () => {
    const before = plain('@Meu Arq now')
    const path = nextTrigger(file, before, at(8), plain('@Meu now'))
    const selection = nextTrigger(path, before, { start: 5, end: 7 }, 'Move')
    const after = plain('@Meu Uniq now')
    const replaced = nextTrigger(selection, after, at(8), before)

    expect(nextTrigger(selection, before, at(7), 'Move')).toMatchObject({
      _tag: 'Open',
      character: '@',
      query: 'Meu Ar',
    })

    expect(replaced).toMatchObject({ _tag: 'Open', character: '@', query: 'Meu Uni' })

    expect(
      replaced._tag === 'Open' && withTriggerChip(after, replaced, { label: '@Uniq', target: 'a' }),
    ).toEqual({ text: '@Uniq now', mentions: [{ start: 0, end: 5, target: 'a' }] })
  })

  test('keeps the active row while the query stays and starts at the first row when it changes', () => {
    const moved = nextTrigger(open(0, 'st', 'stop'), plain('/st'), at(3))
    const typed = nextTrigger(open(0, 'st', 'stop'), plain('/sto'), at(4))

    expect([moved, typed]).toEqual([open(0, 'st', 'stop'), open(0, 'sto', null)])
  })

  test('closes when the caret leaves the trigger', () => {
    expect(nextTrigger(open(4, 'mo'), plain('Fix /mo'), at(2))).toEqual(closedTrigger)
  })

  test('keeps a dismissed trigger closed while the user types the same word and opens the next one', () => {
    const dismissed = dismissedTrigger(open(0, 'mo'))
    const typing = nextTrigger(dismissed, plain('/mod'), at(4))
    const next = nextTrigger(typing, plain('/mod /'), at(6))

    expect([typing, next]).toEqual([Trigger.Dismissed({ start: 0 }), open(5, '')])
  })
})

test('replaces the typed trigger with a chip and one separating space', () => {
  const chip = { label: '@src/quote.ts', target: 'q' }
  const found = Trigger.Open({ character: '@', start: 5, query: 'quo', active: null })

  expect([
    withTriggerChip(plain('Read @quo'), found, chip),
    withTriggerChip(plain('Read @quo now'), found, chip),
  ]).toEqual([
    { text: 'Read @src/quote.ts ', mentions: [{ start: 5, end: 18, target: 'q' }] },
    { text: 'Read @src/quote.ts now', mentions: [{ start: 5, end: 18, target: 'q' }] },
  ])
})

test('keeps the typed query when the chip does not fit the message limit', () => {
  const full = plain(`${'x'.repeat(threadInputLength - 5)} @quo`)

  const found = Trigger.Open({
    character: '@',
    start: threadInputLength - 4,
    query: 'quo',
    active: null,
  })

  expect(withTriggerChip(full, found, { label: '@src/quote.ts', target: 'q' })).toEqual(full)
})

test('removes the rest of the typed word after the caret, up to a space or a chip', () => {
  const chipped: ChipText<string> = {
    text: '/modela.png',
    mentions: [{ start: 6, end: 11, target: 'a' }],
  }

  expect([
    withoutTriggerText(plain('Use /model now'), open(4, 'mo')),
    withoutTriggerText(chipped, open(0, 'mo')),
  ]).toEqual([plain('Use  now'), { text: 'a.png', mentions: [{ start: 0, end: 5, target: 'a' }] }])
})

test('removes nothing when the text moved under an open trigger', () => {
  const covered: ChipText<string> = {
    text: '/mo bug',
    mentions: [{ start: 0, end: 3, target: 'a' }],
  }

  expect([
    withoutTriggerText(plain('Fix /mo bug'), open(6, 'mo')),
    withoutTriggerText(plain('Fixa/mo bug'), open(4, 'mo')),
    withoutTriggerText(covered, open(0, 'mo')),
  ]).toEqual([undefined, undefined, undefined])
})
