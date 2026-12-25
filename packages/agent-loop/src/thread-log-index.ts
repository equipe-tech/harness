import { Database, SQLiteError } from 'bun:sqlite'

import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Semaphore } from 'effect'

import { denseExcerpt } from './dense-excerpt.ts'
import type { RecallableEvent } from './recall-records.ts'
import { ToolFailure } from './tool-registry.ts'

type Hit = { readonly position: number; readonly excerpt: string }

const denseUses = 512
const denseWork = 200_000_000

export const logCharacterLimit = 8 * 1024 * 1024

const open = () => {
  const db = new Database(':memory:')

  db.run('PRAGMA page_size = 4096')

  db.run('PRAGMA temp_store = MEMORY')

  db.run('PRAGMA max_page_count = 4096')

  db.run("CREATE VIRTUAL TABLE words USING fts5(body, tokenize='unicode61 remove_diacritics 2')")

  db.run("CREATE VIRTUAL TABLE word_terms USING fts5vocab(words, 'instance')")

  return db
}

const createIndex = (db: Database, slot: number) => {
  const table = `entries_${slot}`

  db.run(`CREATE VIRTUAL TABLE ${table} USING fts5(body, tokenize='unicode61 remove_diacritics 2')`)

  db.run(`CREATE VIRTUAL TABLE uses_${slot} USING fts5vocab(${table}, 'instance')`)

  const insert = db.prepare(`INSERT INTO ${table}(rowid, body) VALUES (?, ?)`)

  const ranked = db.prepare<{ readonly position: number }, [string, number]>(
    `SELECT rowid - 1 AS position FROM ${table}
    WHERE ${table} MATCH ? ORDER BY rank, rowid DESC LIMIT ?`,
  )

  const snippet = db.prepare<{ readonly excerpt: string }, [string, number]>(
    `SELECT snippet(${table}, 0, '', '', '…', 24) AS excerpt
    FROM ${table} WHERE ${table} MATCH ? AND rowid = ?`,
  )

  const counted = db.prepare<{ readonly position: number; readonly uses: number }, [string]>(
    `SELECT u.doc - 1 AS position, COUNT(*) AS uses FROM word_terms w
    CROSS JOIN uses_${slot} u ON u.term = w.term
    WHERE w.offset = 0 AND u.doc IN (SELECT value + 1 FROM json_each(?)) GROUP BY u.doc`,
  )

  const texts: Array<string> = []

  const extend = db.transaction((rows: ReadonlyArray<string>) => {
    let size = 0

    for (let i = texts.length; i < rows.length; i++) {
      const text = rows[i]

      if (text === undefined) {
        break
      }

      insert.run(i + 1, text.replaceAll('\0', ' '))

      texts.push(text)

      size += text.length

      if (size >= 65_536) {
        break
      }
    }
  })

  const denseRecords = (positions: ReadonlyArray<number>, words: ReadonlyArray<string>) => {
    const long = positions.filter((position) => (texts[position]?.length ?? 0) > denseUses)

    if (!long.length) {
      return new Set<number>()
    }

    db.run('DELETE FROM words')

    for (const word of words) {
      db.run('INSERT INTO words(body) VALUES (?)', [word])
    }

    return new Set(
      counted
        .all(JSON.stringify(long))
        .filter(
          ({ position, uses }) =>
            uses > denseUses || uses * (texts[position]?.length ?? 0) > denseWork,
        )
        .map(({ position }) => position),
    )
  }

  const find = (query: string, limit: number) => {
    const words = query.slice(1, -1).split('" OR "')
    const positions = ranked.all(query, limit).map(({ position }) => position)
    const dense = denseRecords(positions, words)

    return positions.map((position): Hit => {
      const text = texts[position] ?? ''

      return {
        position,
        excerpt: dense.has(position)
          ? denseExcerpt(text, words)
          : (snippet.get(query, position + 1)?.excerpt ?? text),
      }
    })
  }

  const drop = () => {
    for (const statement of [insert, ranked, snippet, counted]) {
      statement.finalize()
    }

    db.run(`DROP TABLE uses_${slot}`)

    db.run(`DROP TABLE ${table}`)
  }

  return { texts, extend, find, drop }
}

export type LogProjection = {
  readonly characters: number
  readonly counts: { readonly user: number; readonly assistant: number; readonly tool: number }
  readonly records: ReadonlyArray<RecallableEvent & { readonly recordedAt: number | null }>
}

type Entry = {
  readonly thread: ThreadId
  readonly index: ReturnType<typeof createIndex>
  readonly characters: number
}

const makeIndex = () => {
  const indexes = new Set<Entry>()
  const lock = Semaphore.makeUnsafe(1)
  let db: Database | undefined
  let slot = 0
  let retained = 0

  const clear = () => {
    indexes.clear()

    retained = 0

    db?.close(true)

    db = undefined
  }

  const evict = (characters: number) => {
    for (const oldest of indexes) {
      if (indexes.size < 64 && retained + characters <= logCharacterLimit) {
        break
      }

      indexes.delete(oldest)

      retained -= oldest.characters

      oldest.index.drop()
    }
  }

  const reserve = (thread: ThreadId, rows: ReadonlyArray<string>, characters: number) => {
    const saved = indexes
      .values()
      .find((entry) => entry.thread === thread && entry.index.texts.every((t, i) => t === rows[i]))

    if (saved) {
      indexes.delete(saved)

      retained -= saved.characters
    }

    evict(characters)

    db ??= open()

    const index = saved?.index ?? createIndex(db, ++slot)

    indexes.add({ thread, index, characters })

    retained += characters

    return index
  }

  const attempt = <A>(run: () => A) =>
    Effect.try({
      try: run,
      catch: (error) => {
        const full = error instanceof SQLiteError && error.code === 'SQLITE_FULL'

        const retry = full && indexes.size > 1

        clear()

        return { retry }
      },
    })

  const search = Effect.fnUntraced(
    function* (
      thread: ThreadId,
      rows: ReadonlyArray<string>,
      characters: number,
      query: string,
      limit: number,
    ) {
      const index = yield* attempt(() => reserve(thread, rows, characters))

      while (index.texts.length < rows.length) {
        yield* attempt(() => index.extend(rows))

        yield* Effect.yieldNow
      }

      return yield* attempt(() => index.find(query, limit))
    },
    (effect) =>
      effect.pipe(
        Effect.retry({ times: 1, while: (error) => error.retry }),
        Effect.mapError(
          () =>
            new ToolFailure({ message: 'Cannot search this log. Narrow the range or use query.' }),
        ),
        Semaphore.withPermit(lock),
      ),
  )

  return { clear, search }
}

export const makeThreadLogIndex = Effect.acquireRelease(Effect.sync(makeIndex), (index) =>
  Effect.sync(index.clear),
)
