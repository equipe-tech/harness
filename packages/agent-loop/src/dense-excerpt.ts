import { Database } from 'bun:sqlite'

export const splitText = (text: string, size: number) =>
  text.match(new RegExp(`[^]{1,${size}}[\\p{L}\\p{N}\\p{Co}]{0,96}`, 'gu')) ?? []

const passageExcerpt = (text: string, words: ReadonlyArray<string>, size: number) => {
  using db = new Database(':memory:')

  db.run("CREATE VIRTUAL TABLE passages USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  const insert = db.prepare('INSERT INTO passages(body) VALUES (?)')
  const pieces = splitText(text, size)
  const quoted = words.map((word) => `"${word}"`)

  db.transaction(() => pieces.forEach((piece, i) => insert.run(piece + (pieces[i + 1] ?? ''))))()

  const ranked = db.query<{ id: number }, [string, number | bigint, number]>(
    `SELECT p.rowid AS id FROM json_each(?) w CROSS JOIN passages p
    WHERE p.passages MATCH w.value AND p.rowid > ?
    GROUP BY p.rowid ORDER BY COUNT(*) DESC, p.rowid LIMIT ?`,
  )

  const snippet = db.query<{ excerpt: string }, [string, number | bigint]>(
    `SELECT snippet(passages, 0, '', '', '…', 24) AS excerpt
    FROM passages WHERE passages MATCH ? AND rowid = ?`,
  )

  const excerpts: Array<string> = []
  const choices = words.length > 1 ? 8 : 1

  for (const { id } of ranked.all(JSON.stringify(quoted), 0, pieces.length)) {
    const start = Math.max(0, id - 2)
    const context = pieces.slice(start, id + 2)
    const { lastInsertRowid } = insert.run(context.join('').trim())
    const found = snippet.get(quoted.join(' OR '), lastInsertRowid)

    if (found) {
      const lead = start > 0 && !found.excerpt.startsWith('…') ? '…' : ''
      const cut = start + context.length < pieces.length
      const tail = cut && !found.excerpt.endsWith('…') ? '…' : ''

      excerpts.push(`${lead}${found.excerpt}${tail}`)
    }

    if (excerpts.length === choices) {
      break
    }
  }

  const { lastInsertRowid: last } = insert.run('')

  excerpts.forEach((excerpt) => insert.run(excerpt))

  const best = ranked.get(JSON.stringify(quoted), last, 1)

  return best ? excerpts[best.id - Number(last) - 1] : undefined
}

export const denseExcerpt = (body: string, words: ReadonlyArray<string>) => {
  const text = body.replaceAll('\0', ' ')
  let size = 96
  let excerpt = passageExcerpt(text, words, size)

  while (excerpt === undefined && size < text.length) {
    size *= 64

    excerpt = passageExcerpt(text, words, size)
  }

  return excerpt ?? text
}
