import { Database } from 'bun:sqlite'

const excerptLimit = 396
const candidateLimit = 64
const token = String.raw`\p{L}\p{N}\p{Co}\u0300-\u0331`
const piece = new RegExp(`[^]{1,56}[${token}]{0,10}`, 'gu')
const wordStart = new RegExp(`^[${token}]+`, 'u')
const wordEnd = new RegExp(`[${token}]$`, 'u')
const shortWordEnd = new RegExp(`(?<![${token}])[${token}]{1,64}$`, 'u')
const gap = new RegExp(`[^${token}]{3,}|[\\u0300-\\u0331]{3,}`, 'gu')

export const splitText = (text: string) => text.match(piece) ?? []

export const contextOf = (pieces: ReadonlyArray<string>, passage: number) => {
  const wide = { start: Math.max(0, passage - 1), end: passage + 4 }
  const fits = pieces.slice(wide.start, wide.end).join('').length <= excerptLimit
  const { start, end } = fits ? wide : { start: passage, end: passage + 3 }
  const text = pieces.slice(start, end).join('')
  const startsInWord = wordEnd.test(pieces[start - 1] ?? '')
  const endsInWord = wordStart.test(pieces[end] ?? '')
  const opened = startsInWord ? text.replace(wordStart, '') : text

  return {
    text: (endsInWord ? opened.replace(shortWordEnd, '') : opened).trim(),
    mark: (excerpt: string) => {
      const lead = start > 0 && !excerpt.startsWith('…') ? '…' : ''
      const tail = end < pieces.length && !excerpt.endsWith('…') ? '…' : ''

      return `${lead}${excerpt}${tail}`
    },
  }
}

const passageExcerpt = (text: string, words: ReadonlyArray<string>) => {
  using db = new Database(':memory:')

  db.run("CREATE VIRTUAL TABLE passages USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  const insert = db.prepare('INSERT INTO passages(body) VALUES (?)')
  const pieces = splitText(text)

  db.transaction(() => pieces.forEach((_, i) => insert.run(pieces.slice(i, i + 3).join(''))))()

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
  const choices = words.length > 1 ? 4 : 1

  for (const { id } of ranked.all(JSON.stringify(words), 0, candidateLimit)) {
    const context = contextOf(pieces, id - 1)
    const { lastInsertRowid } = insert.run(context.text)
    const found = snippet.get(words.join(' OR '), lastInsertRowid)

    if (found) {
      excerpts.push(context.mark(found.excerpt))
    }

    if (excerpts.length === choices) {
      break
    }
  }

  const { lastInsertRowid: last } = insert.run('')

  excerpts.forEach((excerpt) => insert.run(excerpt))

  const best = ranked.get(JSON.stringify(words), last, 1)

  return excerpts[best ? best.id - Number(last) - 1 : 0]
}

const shortenGap = (run: string) =>
  /^[\u0300-\u0331]+$/.test(run) ? run.slice(0, 2) : `${run.slice(0, 1)}…`

const lowerAscii = (word: string) => word.replaceAll(/[A-Z]+/g, (run) => run.toLowerCase())

export const denseExcerpt = (body: string, words: ReadonlyArray<string>) => {
  const text = body.replaceAll('\0', ' ')

  const distinct = new Map(words.map((word) => [lowerAscii(word), word]))

  const starts = Array.from(distinct.values(), (word) => {
    const letters = word.replace(/^\p{M}+/u, '')
    const start = Array.from(letters).slice(0, 32).join('')

    return start === letters ? `"${letters}"` : `"${start}"*`
  })

  return (
    passageExcerpt(text, starts) ??
    passageExcerpt(text.replaceAll(gap, shortenGap), starts) ??
    `${text.slice(0, excerptLimit)}…`
  )
}
