import { Database } from 'bun:sqlite'

import { Effect, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { logCharacterLimit } from './thread-log-index.ts'
import { logRecordLimit } from './thread-log.ts'

const wholeThreadMatches = 256

const Totals = Schema.Struct({
  user: Schema.Natural,
  assistant: Schema.Natural,
  tool: Schema.Natural,
  words: Schema.Natural,
  characters: Schema.Natural,
})

const totals = Schema.decodeUnknownEffect(Totals)

const matching = Schema.decodeUnknownEffect(
  Schema.Struct({ records: Schema.Natural, words: Schema.Natural }),
)

export const locatedHits = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      sequence: Schema.Natural,
      reference: Schema.NullOr(Schema.Natural),
      locator: Schema.fromJsonString(Schema.Array(Schema.Json)),
    }),
  ),
)

export const hitColumns = (sql: SqlClient.SqlClient) =>
  sql`r.sequence,r.reference,json_array(r.sequence,r.source,r.recorded_at,r.run_id,
    r.tool,r.files,r.reference,r.checksum,r.signals) AS locator`

export const inventory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  filter: Statement.Fragment,
) {
  const [row] = yield* sql`SELECT
    COUNT(*) FILTER (WHERE source='user') AS user,
    COUNT(*) FILTER (WHERE source='assistant') AS assistant,
    COUNT(*) FILTER (WHERE source='tool') AS tool,
    COALESCE(SUM(words),0) AS words, COALESCE(SUM(characters),0) AS characters
    FROM thread_search_records r WHERE ${filter}`

  const { words, characters, ...counts } = yield* totals(row)

  return { counts, words, characters }
})

const tokenized = <A>(texts: ReadonlyArray<string>, read: (db: Database) => A) => {
  using db = new Database(':memory:')

  db.run("CREATE VIRTUAL TABLE phrases USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  db.run("CREATE VIRTUAL TABLE terms USING fts5vocab(phrases, 'instance')")

  const insert = db.prepare('INSERT INTO phrases(body) VALUES (?)')

  for (const text of texts) {
    insert.run(text.replaceAll('\0', ' '))
  }

  return read(db)
}

const searchTerms = (words: ReadonlyArray<string>) =>
  tokenized(words, (db) =>
    db
      .query<{ phrase: number; place: number; term: string }, []>(
        'SELECT doc AS phrase, offset AS place, term FROM terms',
      )
      .all(),
  )

export const hasSplitWord = (words: ReadonlyArray<string>) =>
  searchTerms(words).some(({ place }) => place > 0)

export const matchingTexts = (texts: ReadonlyArray<string>, expression: string) =>
  tokenized(
    texts,
    (db) =>
      new Set(
        db
          .query<{ position: number }, [string]>(
            'SELECT rowid - 1 AS position FROM phrases WHERE phrases MATCH ?',
          )
          .all(expression)
          .map(({ position }) => position),
      ),
  )

type RankedSearch = {
  readonly match: string
  readonly words: ReadonlyArray<string>
  readonly filter: Statement.Fragment
  readonly wholeThread: boolean
  readonly limit: number
}

export const rankSavedRecords = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { match, words, filter, wholeThread, limit }: RankedSearch,
) {
  const { counts, words: written, characters } = yield* inventory(sql, filter)

  const matched = sql`SELECT r.* FROM thread_search_terms t
    CROSS JOIN thread_search_records r ON r.id=t.rowid
    WHERE thread_search_terms MATCH ${match} AND ${filter}`

  const [found] =
    yield* sql`SELECT COUNT(*) AS records, COALESCE(SUM(words),0) AS words FROM (${matched})`

  const matches = yield* matching(found)
  const records = counts.user + counts.assistant + counts.tool

  const terms = searchTerms(words)

  const corpus =
    (terms.some(({ place }) => place > 0) ||
      (wholeThread && matches.records > wholeThreadMatches)) &&
    records <= logRecordLimit &&
    characters <= logCharacterLimit
      ? { records, words: written }
      : matches

  if (!matches.records) {
    return { counts, top: [], more: false }
  }

  const top = yield* locatedHits(
    yield* sql`WITH matched AS MATERIALIZED (${matched}),
    phrases AS MATERIALIZED (
      SELECT json_extract(value,'$.phrase') AS phrase, json_extract(value,'$.place') AS place,
        json_extract(value,'$.term') AS term,
        COUNT(*) OVER (PARTITION BY json_extract(value,'$.phrase')) AS size
      FROM json_each(${JSON.stringify(terms)})
    ),
    uses AS MATERIALIZED (
      SELECT p.phrase, w.doc, iif(p.size=1,COUNT(*),COUNT(*)=p.size) AS uses FROM phrases p CROSS JOIN thread_search_words w ON w.term=p.term
      WHERE w.col='body' AND w.doc IN (SELECT id FROM matched)
      GROUP BY p.phrase, w.doc, iif(p.size=1,0,w.offset-p.place)
    ),
    frequencies AS MATERIALIZED (
      SELECT phrase, doc, SUM(uses) AS uses FROM uses GROUP BY phrase, doc HAVING SUM(uses)>0
    ),
    weights AS MATERIALIZED (
      SELECT phrase, max(1e-6,ln((${corpus.records}-COUNT(*)+0.5)/(COUNT(*)+0.5))) AS weight
      FROM frequencies GROUP BY phrase
    ),
    scores AS (
      SELECT f.doc, SUM(w.weight*((f.uses*2.2)
        /(f.uses+1.2*(0.25+0.75*m.words/${corpus.words / corpus.records})))) AS score
      FROM frequencies f JOIN weights w ON w.phrase=f.phrase JOIN matched m ON m.id=f.doc
      GROUP BY f.doc
    )
    SELECT ${hitColumns(sql)} FROM scores s JOIN matched r ON r.id=s.doc
    ORDER BY s.score DESC, r.sequence DESC LIMIT ${limit}`,
  )

  return { counts, top, more: matches.records > limit }
})
