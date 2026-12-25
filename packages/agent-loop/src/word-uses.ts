import { Database } from 'bun:sqlite'

const maximumUses = 512
const maximumWork = 200_000_000

export const maximumUsesOf = (text: string) =>
  Math.min(maximumUses, Math.floor(maximumWork / text.length))

export const wordUses = (db: Database, table: string) => {
  db.run(`CREATE VIRTUAL TABLE temp.${table}_uses USING fts5vocab(main, ${table}, 'instance')`)

  const count = db.prepare<{ readonly uses: number }, [string, number]>(
    `SELECT COUNT(*) AS uses FROM (
      SELECT 1 FROM json_each(?) t CROSS JOIN temp.${table}_uses u ON u.term = t.value LIMIT ?
    )`,
  )

  return {
    exceed: (terms: string, limit: number) => (count.get(terms, limit + 1)?.uses ?? 0) > limit,
    drop: () => {
      count.finalize()

      db.run(`DROP TABLE temp.${table}_uses`)
    },
  }
}

export const recordUses = (words: ReadonlyArray<string>) => {
  const db = new Database(':memory:')

  db.run(
    "CREATE VIRTUAL TABLE record USING fts5(body, content='', tokenize='unicode61 remove_diacritics 2')",
  )

  const uses = wordUses(db, 'record')

  for (const word of words) {
    db.run('INSERT INTO record(body) VALUES (?)', [word])
  }

  const found = db
    .query<{ readonly term: string }, []>('SELECT term FROM temp.record_uses WHERE offset = 0')
    .all()

  const terms = JSON.stringify(found.map(({ term }) => term))

  return {
    terms,
    isDense: (text: string) => {
      db.run("INSERT INTO record(record) VALUES ('delete-all')")

      db.run('INSERT INTO record(body) VALUES (?)', [text.replaceAll('\0', ' ')])

      return uses.exceed(terms, maximumUsesOf(text))
    },
    [Symbol.dispose]: () => db.close(),
  }
}
