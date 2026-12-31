import { Database } from 'bun:sqlite'
import { beforeAll, expect, spyOn, test } from 'bun:test'

import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { contextOf, denseExcerpt, splitText } from './dense-excerpt.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { makeThreadLogIndex } from './thread-log-index.ts'
import { makeLogSearch } from './thread-log.ts'
import { wordUses } from './word-uses.ts'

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
  wideLetters: '𝒕𝒊𝒅𝒆𝒔'.repeat(20_000),
}

test.each(Object.entries(hostile))('bounds the work for a record made of %s', (_, text) => {
  using db = new Database(':memory:')

  db.run("CREATE VIRTUAL TABLE entries USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  db.run("CREATE VIRTUAL TABLE places USING fts5vocab(entries, 'instance')")

  const insert = db.prepare('INSERT INTO entries(body) VALUES (?)')
  const pieces = splitText(text.replaceAll('\0', ' '))
  const contexts = pieces.map((_, i) => contextOf(pieces, i).text)

  contexts.forEach((context) => insert.run(context))

  const [largest] = db
    .query<{ tokens: number }, []>(
      'SELECT COUNT(*) AS tokens FROM places GROUP BY doc ORDER BY tokens DESC LIMIT 1',
    )
    .all()

  expect(pieces.length).toBeLessThanOrEqual(Math.ceil(text.length / 56))
  expect(largest?.tokens).toBeLessThanOrEqual(198)
  expect(Math.max(...contexts.map((context) => context.length))).toBeLessThanOrEqual(396)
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

const searchAll = async (texts: ReadonlyArray<string>, words: string) => {
  const events = sequenced(
    texts.map((text, i) => ({
      _tag: 'ItemCompleted' as const,
      runId: RunId.make('delivery'),
      responseId: ResponseId.make(`answer-${i}`),
      item: { _tag: 'AssistantText' as const, text },
    })),
  )

  const page = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(makeLogSearch, ({ query: read }) =>
        read(ThreadId.make('delivery'), events, { search: words }),
      ),
    ),
  )

  return page.events.map((event) => event.text)
}

const search = async (text: string, words: string) => (await searchAll([text], words))[0]

const parts = (count: number) =>
  Array.from({ length: count }, (_, i) => String.fromCodePoint(97 + (i % 26))).join('\u0903')

const far = `tide\u0903${' '.repeat(3000)}harbor`

const longMatches: Array<[string, string, string, string]> = [
  [
    '30 parts, repeated',
    `${'sand '.repeat(500)}${`${parts(30)} `.repeat(2000)}`,
    parts(30),
    parts(20),
  ],
  [
    '30 parts, once',
    `${'a reef '.repeat(2000)}${parts(30)} ${'a reef '.repeat(2000)}`,
    parts(30),
    parts(20),
  ],
  [
    '30 parts, cut by a sentence start before it',
    `${'sand '.repeat(500)}${`Reef. ${'sand '.repeat(12)}${parts(30)} `.repeat(600)}`,
    parts(30),
    parts(8),
  ],
  [
    '30 parts and an ordinary word',
    `${'tide '.repeat(2000)}${parts(30)} ${'tide '.repeat(2000)}`,
    `${parts(30)} tide`,
    `tide ${parts(6)}`,
  ],
  [
    'parts far apart, repeated',
    `${far} reef `.repeat(600),
    'tide\u0903harbor',
    'tide\u0903…harbor',
  ],
  [
    'parts far apart, once',
    `${'tide reef '.repeat(2000)}${far} ${'tide reef '.repeat(2000)}`,
    'tide\u0903harbor',
    'tide\u0903…harbor',
  ],
  [
    '1,500 letters',
    `${'sand '.repeat(500)}${`${'q'.repeat(1500)} reef `.repeat(600)}`,
    'q'.repeat(1500),
    'q'.repeat(32),
  ],
]

test.each(longMatches)(
  'previews a long match without clipping it: %s',
  async (_, text, word, shown) => {
    const preview = await search(text, word)

    expect(preview).toContain(shown)
    expect(preview).not.toContain('[excerpt omitted]')
    expect(preview?.length).toBeLessThanOrEqual(400)
  },
)

test.each([66, 132, 150, 199])(
  'ignores the end of a word of %i more letters that looks like the search word',
  (letters) => {
    const long = `${'x'.repeat(letters)}tide `
    const text = `${long.repeat(200)}The real tide. ${'sand '.repeat(600)}`

    expect(denseExcerpt(text, ['tide'])).toContain('The real tide.')
  },
)

test('ignores the end of a long word when a cut falls next to its accent', () => {
  const long = `${'x'.repeat(46)}\u0301tide sand sand sand `

  expect(denseExcerpt(`${long.repeat(120)}The real tide.`, ['tide'])).toContain('The real tide.')
})

const cut = `keeper ${'sand '.repeat(9)}ten lighthouse`

test('ignores the start of a longer word where the text around a passage ends', () => {
  const text = `${cut.repeat(50)}keeper. The real lighthouse. ${'sand '.repeat(600)}`

  expect(denseExcerpt(text, ['lighthouse'])).toContain('The real lighthouse.')
})

test('stops after 64 passages without a real match and shows the start of the record', () => {
  const text = `${cut.repeat(500)}keeper. The real lighthouse. ${'sand '.repeat(600)}`

  const excerpt = denseExcerpt(text, ['lighthouse'])

  expect(excerpt).toStartWith('keeper sand')
  expect(excerpt).toEndWith('…')
  expect(excerpt.length).toBeLessThanOrEqual(400)
})

test('keeps search words apart that SQLite does not treat as the same', () => {
  const composed = '\uAC00'
  const decomposed = '\u1100\u1161'
  const text = `${'sand '.repeat(600)}${composed} end`

  expect(denseExcerpt(text, [composed, decomposed])).toContain(composed)
})

test('finds a word that starts with 32 marks', () => {
  const text = `${'sand '.repeat(600)}harbor end`

  expect(denseExcerpt(text, [`${'\u0903'.repeat(32)}harbor`])).toContain('harbor')
})

const padded = (uses: number, characters: number) => {
  const sand = 'sand '.repeat(characters / 10)

  return `${sand}tide ${sand}${'tide '.repeat(uses - 1)}`
}

test('counts the uses of each record on a page alone', async () => {
  const [dense, sparse] = await searchAll([padded(513, 6000), padded(512, 9000)], 'tide')

  expect(dense).toStartWith('…sand sand')
  expect(sparse).toStartWith('…tide tide')
})

test('counts both letter cases of a search word toward the limit', async () => {
  expect(await search(padded(256, 6000), 'tide TIDE')).toStartWith('…tide tide')

  expect(await search(padded(257, 6000), 'tide TIDE')).toStartWith('…sand sand')
})

test('checks a page against the lowest limit of its records', async () => {
  const [short, long] = await searchAll([padded(30, 2000), padded(100, 2_100_000)], 'tide')

  expect(long).toStartWith('…sand sand')
  expect(short).toStartWith('…tide tide')
})

test('a search of a finished index writes nothing to it', async () => {
  const run = spyOn(Database.prototype, 'run')
  const thread = ThreadId.make('delivery')
  const body = padded(600, 6000)

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { search } = yield* makeThreadLogIndex

        yield* search(thread, [body], body.length, '"sand"', 1)

        const [index] = run.mock.contexts

        run.call(index, 'PRAGMA query_only = ON')

        run.mockClear()

        const [hit] = yield* search(thread, [body], body.length, '"tide"', 1)

        expect(hit?.excerpt).toStartWith('…sand sand')
        expect(run).toHaveBeenCalled()
        expect(run.mock.contexts).not.toContain(index)

        run.call(index, 'PRAGMA query_only = OFF')
      }),
    ),
  ).finally(() => run.mockRestore())
})

test('counts uses for 64 tables in a full database', () => {
  using db = new Database(':memory:')

  const tables = Array.from({ length: 64 }, (_, i) => `entries_${i}`)

  tables.forEach((table) => db.run(`CREATE VIRTUAL TABLE ${table} USING fts5(body)`))

  db.run("INSERT INTO entries_63(body) VALUES ('tide tide')")

  const pages = db.query<{ page_count: number }, []>('PRAGMA page_count').get()?.page_count

  db.run(`PRAGMA max_page_count = ${pages}`)

  const [last] = tables.map((table) => wordUses(db, table)).slice(-1)

  expect(last?.exceed('["tide"]', 1)).toBeTrue()
})

test.each([
  [512, 6000, '…tide tide'],
  [513, 6000, '…sand sand'],
  [90, 2_100_000, '…tide tide'],
  [100, 2_100_000, '…sand sand'],
])(
  'a record with %i uses and over %i characters takes its excerpt from the whole record or a passage',
  async (uses, characters, start) => {
    expect(await search(padded(uses, characters), 'tide')).toStartWith(start)
  },
)

const source = `
  import { Effect } from 'effect'
  import { makeLogSearch } from './thread-log.ts'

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
        const { query: read } = yield* makeLogSearch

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
