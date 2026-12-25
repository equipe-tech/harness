import { Database } from 'bun:sqlite'

const maximumUses = 512
const maximumWork = 200_000_000

export const maximumUsesOf = (text: string) =>
  Math.min(maximumUses, Math.floor(maximumWork / text.length))

export const wordUses = (db: Database, table: string) => {
  db.run(`CREATE VIRTUAL TABLE ${table}_uses USING fts5vocab(${table}, 'instance')`)

  const count = db.prepare<{ readonly uses: number }, [string, number]>(
    `SELECT COUNT(*) AS uses FROM (
      SELECT 1 FROM json_each(?) t CROSS JOIN ${table}_uses u ON u.term = t.value LIMIT ?
    )`,
  )

  return {
    exceed: (terms: string, limit: number) => (count.get(terms, limit + 1)?.uses ?? 0) > limit,
    drop: () => {
      count.finalize()

      db.run(`DROP TABLE ${table}_uses`)
    },
  }
}

export const recordUses = (terms: string) => {
  const db = new Database(':memory:')

  db.run(
    "CREATE VIRTUAL TABLE record USING fts5(body, content='', tokenize='unicode61 remove_diacritics 2')",
  )

  const uses = wordUses(db, 'record')

  return {
    isDense: (text: string) => {
      db.run("INSERT INTO record(record) VALUES ('delete-all')")

      db.run('INSERT INTO record(body) VALUES (?)', [text.replaceAll('\0', ' ')])

      return uses.exceed(terms, maximumUsesOf(text))
    },
    [Symbol.dispose]: () => db.close(),
  }
}
