import { expect, test } from 'bun:test'

import { messageSnippet, readableText } from './message-text.ts'

const snippet = (text: string, word: string) => messageSnippet(text, text.indexOf(word))

test('starts excerpts a few words before the match, cuts whole characters and hides Markdown marks', () => {
  const long = `${'lead '.repeat(60)}the NEEDLE sits here ${'tail '.repeat(60)}`
  const cut = snippet(long, 'NEEDLE')

  expect(cut.length).toBeLessThanOrEqual(240)
  expect(cut).toMatch(/^…(lead ){2,4}the NEEDLE sits here/u)
  expect(cut).toEndWith('…')
  expect(snippet(`${'word\n\n  '.repeat(60)}un café`, 'café')).toMatch(/un café$/u)
  expect(snippet(`x${'🚀'.repeat(200)}needle`, 'needle').isWellFormed()).toBe(true)
  expect(snippet(`needle${' '.repeat(473)}🚀 tail`, 'needle')).toBe('needle 🚀…')
  expect(snippet(`match${' '.repeat(474)}🇺🇸 🇫🇷 rest`, 'match')).toBe('match 🇺🇸…')
  expect(snippet(`match${' '.repeat(470)}👨‍👩‍👧 rest`, 'match')).toBe('match 👨‍👩‍👧…')
  expect(snippet(`needle${' '.repeat(473)}\r\n`, 'needle')).toBe('needle')

  const thai = 'ภาษาไทยเขียนต่อกันไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้'

  expect(snippet(thai, 'ค้นหา')).toBe('…นไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้')
  expect(snippet(`${'👍🏽'.repeat(10)}OKneedle`, 'needle')).toBe(`…${'👍🏽'.repeat(5)}OKneedle`)
  expect(snippet(`x${'👩‍💻'.repeat(6)}--needle`, 'needle')).toBe(`…${'👩‍💻'.repeat(4)}--needle`)
  expect(snippet(`start${'🇨🇦'.repeat(8)}--needle`, 'needle')).toBe(`…${'🇨🇦'.repeat(5)}--needle`)
  expect(snippet(`${'\u0600'.repeat(300)}needle`, 'needle')).toMatch(/needle/u)

  const flagCut = snippet(`needle${'a'.repeat(230)}🇧🇩 tail`, 'needle')

  expect(flagCut).toBe(`needle${'a'.repeat(230)}…`)

  const familyCut = snippet(`needle${'a'.repeat(228)}👨\u200d👩\u200d👧 tail`, 'needle')

  expect(familyCut).toBe(`needle${'a'.repeat(228)}…`)
  expect(messageSnippet('Use **bold** and `code` here', 0)).toBe('Use bold and code here')
  expect(messageSnippet('Call __init__ first', 0)).toBe('Call __init__ first')

  expect(messageSnippet('Lint `src/**/*.ts` and **/*.tsx files', 0)).toBe(
    'Lint src/**/*.ts and **/*.tsx files',
  )

  expect(messageSnippet('Is `2**10` or 2 ** 10 slow, **really**?', 0)).toBe(
    'Is 2**10 or 2 ** 10 slow, really?',
  )

  expect(messageSnippet('```py\nf(**kwargs)\n```\n\n**/a and **b**', 0)).toBe(
    'py f(**kwargs) **/a and b',
  )

  expect(messageSnippet('Press ` then ``` to open the console', 0)).toBe(
    'Press ` then ``` to open the console',
  )

  expect(messageSnippet('Run:\n   ```sh\nls -la', 0)).toBe('Run: sh ls -la')

  const longBold = `**needle ${'important text '.repeat(40)}end**`

  expect(snippet(longBold, 'needle')).toMatch(/^needle important text /u)

  expect(
    snippet(`Remember: **always run the formatter before the needle change** ok`, 'needle'),
  ).toBe('…formatter before the needle change ok')

  expect(snippet(`\`f(**a, ${'x'.repeat(40)} needle **b)\` ok`, 'needle')).toBe('…needle **b) ok')

  expect(
    messageSnippet('| Write marmot docs | <input type="checkbox" checked disabled> |', 0),
  ).toBe('| Write marmot docs | |')

  expect(snippet(`${'word '.repeat(20)}needle`, 'needle')).toBe('…word word word word needle')
})

test('reads a link as its label and leaves code alone', () => {
  expect(readableText('See [the docs](https://x.test/a_(b)) and ![plan](/tmp/plan.png)')).toBe(
    'See the docs and plan',
  )

  expect(readableText('Call `a[0](b)` in [code](x)')).toBe('Call `a[0](b)` in code')
})
