import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'

import { denseExcerpt, passages } from './dense-excerpt.ts'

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
  oneToken: `${'x'.repeat(200_000)} tide`,
  sentences: 'tide. '.repeat(50_000),
}

test.each(Object.entries(hostile))('bounds the work for a record made of %s', (_, text) => {
  using db = new Database(':memory:')

  db.run("CREATE VIRTUAL TABLE entries USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  db.run("CREATE VIRTUAL TABLE places USING fts5vocab(entries, 'instance')")

  const insert = db.prepare('INSERT INTO entries(body) VALUES (?)')
  const rows = passages(text.replaceAll('\0', ' '))

  rows.forEach((row) => insert.run(row))

  const [largest] = db
    .query<{ tokens: number }, []>(
      'SELECT COUNT(*) AS tokens FROM places GROUP BY doc ORDER BY tokens DESC LIMIT 1',
    )
    .all()

  expect(largest?.tokens).toBeLessThanOrEqual(1024)
  expect(rows.length).toBeLessThanOrEqual(Math.ceil(text.length / 512))
  expect(denseExcerpt(text, ['tide'])).toContain('tide')
})

test('prefers a passage with more of the words, even late in the record', () => {
  const text = `${'tide '.repeat(5000)}Low water. The tide leaves the harbor at dawn. ${'tide '.repeat(5000)}`

  expect(denseExcerpt(text, ['tide', 'harbor'])).toStartWith('…The tide leaves the harbor at dawn.')
})

test('prefers words that fit in one excerpt over words spread across a passage', () => {
  const spread = `harbor ${'tide '.repeat(40)}pier `
  const text = `${spread}${'tide '.repeat(5000)}. The tide leaves the harbor pier.`

  expect(denseExcerpt(text, ['tide', 'harbor', 'pier'])).toEndWith(
    'The tide leaves the harbor pier.',
  )
})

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
