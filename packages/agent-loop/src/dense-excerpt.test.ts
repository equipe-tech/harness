import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'

import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { denseExcerpt, splitText } from './dense-excerpt.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { makeThreadLog } from './thread-log.ts'

const hostile = {
  noncharacters: 'tide \uFDD0 \uFDD1 '.repeat(20_000),
  initials: Array.from({ length: 60_000 }, (_, i) =>
    i % 2 ? 'tide' : String.fromCodePoint(0x4e_00 + ((i / 2) % 3000)),
  ).join(' '),
  nul: 'tide\0'.repeat(50_000),
  surrogates: 'tide \uD800 \uDC00 '.repeat(20_000),
  unbroken: 'tide_'.repeat(50_000),
  foreignSeparators: 'tide。'.repeat(50_000),
  splitLetters: 'tide\u0903'.repeat(50_000),
  vowelSigns: 'a\u19B0'.repeat(50_000),
  oneToken: `${'x'.repeat(200_000)} tide`,
  sentences: 'tide. '.repeat(50_000),
}

test.each(Object.entries(hostile))('bounds the work for a record made of %s', (_, text) => {
  using db = new Database(':memory:')

  db.run("CREATE VIRTUAL TABLE entries USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  db.run("CREATE VIRTUAL TABLE places USING fts5vocab(entries, 'instance')")

  const insert = db.prepare('INSERT INTO entries(body) VALUES (?)')
  const pieces = splitText(text.replaceAll('\0', ' '), 96)

  pieces.forEach((piece) => insert.run(piece))

  const [largest] = db
    .query<{ tokens: number }, []>(
      'SELECT COUNT(*) AS tokens FROM places GROUP BY doc ORDER BY tokens DESC LIMIT 1',
    )
    .all()

  expect(largest?.tokens).toBeLessThanOrEqual(96)
  expect(pieces.length).toBeLessThanOrEqual(Math.ceil(text.length / 96))
  expect(denseExcerpt(`${text} tide`, ['tide'])).toContain('tide')
})

test('prefers a passage with more of the words, even late in the record', () => {
  const text = `${'tide '.repeat(5000)}Low water. The tide leaves the harbor at dawn. ${'tide '.repeat(5000)}`

  expect(denseExcerpt(text, ['tide', 'harbor'])).toStartWith('…The tide leaves the harbor at dawn.')
})

test('prefers words that fit in one excerpt, even when the record lacks another word', () => {
  const spread = `harbor ${'tide '.repeat(40)}pier `
  const text = `${spread}${'tide '.repeat(5000)}. The tide leaves the harbor pier.`

  expect(denseExcerpt(text, ['tide', 'harbor', 'pier', 'missing'])).toEndWith(
    'The tide leaves the harbor pier.',
  )
})

test('prefers words close together over the same words at both ends of a passage', () => {
  const spread = `tide ${'sand '.repeat(28)}harbor ${'sand '.repeat(100)}`
  const text = `${spread.repeat(3)}${'tide '.repeat(600)}. The tide leaves the harbor at dawn.`

  expect(denseExcerpt(text, ['tide', 'harbor'])).toContain('The tide leaves the harbor')
})

test('shows both ends of a match that is longer than a passage', () => {
  const match = `tide\u0903${' '.repeat(3000)}harbor`
  const text = `${'sand '.repeat(500)}${`${match} reef `.repeat(600)}${'sand '.repeat(500)}`
  const excerpt = denseExcerpt(text, ['tide\u0903harbor'])

  expect(excerpt).toContain(match)
  expect(excerpt.length).toBeLessThan(40_000)
})

test('ignores the end of a long word that looks like a search word after a cut', () => {
  const sand = 'sand '.repeat(600)
  const text = `${'x'.repeat(192)}tide ${sand}The real tide. ${sand}${'tide '.repeat(600)}`

  expect(denseExcerpt(text, ['tide'])).toContain('The real tide.')
})

const search = async (text: string, words: string) => {
  const events = sequenced([
    {
      _tag: 'ItemCompleted',
      runId: RunId.make('delivery'),
      responseId: ResponseId.make('answer'),
      item: { _tag: 'AssistantText', text },
    },
  ])

  const page = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(makeThreadLog, (read) =>
        read(ThreadId.make('delivery'), events, { search: words }),
      ),
    ),
  )

  return page.events[0]?.text
}

test.each([
  [512, 6000, '…tide tide'],
  [513, 6000, '…sand sand'],
  [90, 2_100_000, '…tide tide'],
  [100, 2_100_000, '…sand sand'],
])(
  'a record with %i uses and over %i characters takes its excerpt from the whole record or a passage',
  async (uses, characters, start) => {
    const sand = 'sand '.repeat(characters / 10)
    const text = `${sand}tide ${sand}${'tide '.repeat(uses - 1)}`

    expect(await search(text, 'tide')).toStartWith(start)
  },
)

const source = `
  import { Effect } from 'effect'
  import { makeThreadLog } from './thread-log.ts'

  const end = 'Low water. The tide leaves the harbor at dawn.'
  const texts = [
    'tide '.repeat(240_000) + end,
    'tide \\uFDD0 \\uFDD1 '.repeat(240_000) + end,
    'tide\\0'.repeat(240_000) + end,
    'tide\\u0903'.repeat(240_000) + ' ' + end,
    ('tide ' + 'x. '.repeat(5000)).repeat(500) + end,
  ]

  const excerpts = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* makeThreadLog

        return yield* Effect.forEach(texts, (text) =>
          Effect.map(
            read(
              'delivery',
              [{ _tag: 'ItemCompleted', sequence: 1, item: { _tag: 'AssistantText', text } }],
              { search: 'tide harbor' },
            ),
            ({ events }) => events[0].text,
          ),
        )
      }),
    ),
  )

  console.log(JSON.stringify(excerpts))
`

let output = ''

beforeAll(() => {
  const search = Bun.spawnSync([process.execPath, '-e', source], {
    cwd: import.meta.dir,
    timeout: 30_000,
  })

  output = search.stdout.toString().trim()
})

test('a search finishes when its records repeat one word 240,000 times', () => {
  expect(output).toBe(
    JSON.stringify(Array.from({ length: 5 }, () => '…The tide leaves the harbor at dawn.')),
  )
})
