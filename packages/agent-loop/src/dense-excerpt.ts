import { Database } from 'bun:sqlite'

const excerptTokens = 24

export const passages = (text: string) => {
  const pieces = text.match(/[^]{1,512}[\p{L}\p{N}\p{M}\p{Co}]{0,512}/gu) ?? []

  return pieces
    .slice(0, Math.max(1, pieces.length - 1))
    .map((piece, i) => piece + (pieces[i + 1] ?? ''))
}

export const denseExcerpt = (body: string, words: ReadonlyArray<string>) => {
  const text = body.replaceAll('\0', ' ')
  using db = new Database(':memory:')

  db.run("CREATE VIRTUAL TABLE passages USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  const insert = db.prepare('INSERT INTO passages(body) VALUES (?)')
  const rows = passages(text)
  const quoted = words.map((word) => `"${word}"`)

  db.transaction(() => rows.forEach((row) => insert.run(row)))()

  const best = db
    .query<{ id: number }, [string]>(
      `SELECT p.rowid AS id FROM json_each(?) w CROSS JOIN passages p
      WHERE p.passages MATCH w.value GROUP BY p.rowid ORDER BY COUNT(*) DESC, p.rowid LIMIT 1`,
    )
    .get(JSON.stringify([...quoted, `NEAR(${quoted.join(' ')}, ${excerptTokens - 2})`]))

  if (!best) {
    return text
  }

  const found = db
    .query<{ excerpt: string }, [string, number]>(
      `SELECT snippet(passages, 0, '', '', '…', ${excerptTokens}) AS excerpt
      FROM passages WHERE passages MATCH ? AND rowid = ?`,
    )
    .get(quoted.join(' OR '), best.id)

  const excerpt = found?.excerpt ?? ''
  const lead = best.id > 1 && !excerpt.startsWith('…') ? '…' : ''
  const tail = best.id < rows.length && !excerpt.endsWith('…') ? '…' : ''

  return `${lead}${excerpt}${tail}`
}
