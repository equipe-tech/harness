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

const mentionAt = (query: string) => Trigger.Open({ character: '@', start: 4, query, active: null })

const matches = (name: string) => (query: string) => name.includes(query)

const typed = (previous: Trigger, text: string, named = matches('policy import')) =>
  nextTrigger(previous, plain(text), at(text.length), named)

const anything = () => true

describe('nextTrigger', () => {
  test('keeps the active row while the query stays and starts at the first row when it changes', () => {
    const moved = nextTrigger(open(0, 'st', 'stop'), plain('/st'), at(3))
    const typed = nextTrigger(open(0, 'st', 'stop'), plain('/sto'), at(4))

    expect([moved, typed]).toEqual([open(0, 'st', 'stop'), open(0, 'sto', null)])
  })

  test('closes when the caret leaves the trigger', () => {
    expect(nextTrigger(open(4, 'mo'), plain('Fix /mo'), at(2))).toEqual(closedTrigger)
  })

  test('keeps an open @ across spaces only while a name matches, on one line', () => {
    const spaced = typed(mentionAt('policy'), 'Use @policy ')

    expect([
      spaced,
      typed(spaced, 'Use @policy im'),
      typed(mentionAt('policy im'), 'Use @policy in'),
      typed(mentionAt('policy'), 'Use @policy\n'),
      typed(mentionAt(''), 'Use @ '),
      nextTrigger(mentionAt('policy'), plain('Use /policy '), at(12), () => true),
    ]).toEqual([
      mentionAt('policy '),
      mentionAt('policy im'),
      closedTrigger,
      closedTrigger,
      closedTrigger,
      closedTrigger,
    ])
  })

  test('never opens an @ on prose that was closed, dismissed, an address, or a path', () => {
    expect([
      typed(closedTrigger, 'Use @policy im', anything),
      typed(Trigger.Dismissed({ start: 4 }), 'Use @policy im', anything),
      typed(closedTrigger, 'ask me@host now', anything),
      typed(mentionAt('src/app.ts'), 'Use @src/app.ts fix', anything),
      typed(mentionAt('app.ts'), 'Use @app.ts fix', anything),
    ]).toEqual([closedTrigger, closedTrigger, closedTrigger, closedTrigger, closedTrigger])
  })

  test('replaces a whole query with spaces by the picked chip', () => {
    const found = Trigger.Open({ character: '@', start: 4, query: 'policy im', active: 'row' })

    expect(
      withTriggerChip(plain('Use @policy import now'), found, { label: '@Plan', target: 'p' }),
    ).toEqual({ text: 'Use @Plan now', mentions: [{ start: 4, end: 9, target: 'p' }] })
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
