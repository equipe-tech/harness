import { Database, SQLiteError } from 'bun:sqlite'

import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Semaphore } from 'effect'

import type { RecallableEvent } from './recall-records.ts'
import { ToolFailure } from './tool-registry.ts'

type Hit = { readonly position: number; readonly excerpt: string }

export const logCharacterLimit = 8 * 1024 * 1024

const open = () => {
  const db = new Database(':memory:')

  try {
    db.run('PRAGMA page_size = 4096')

    db.run('PRAGMA temp_store = MEMORY')

    db.run('PRAGMA max_page_count = 4096')

    return db
  } catch (error) {
    db.close(true)

    throw error
  }
}

const createIndex = (db: Database, slot: number) => {
  const table = `entries_${slot}`

  db.run(`CREATE VIRTUAL TABLE ${table} USING fts5(body, tokenize='unicode61 remove_diacritics 2')`)

  const insert = db.prepare(`INSERT INTO ${table}(rowid, body) VALUES (?, ?)`)

  const find = db.prepare<Hit, [string, number]>(`
    SELECT rowid - 1 AS position, snippet(${table}, 0, '', '', '…', 24) AS excerpt
    FROM ${table} WHERE ${table} MATCH ? ORDER BY rank, rowid DESC LIMIT ?
  `)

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

  const drop = () => {
    insert.finalize()

    find.finalize()

    db.run(`DROP TABLE ${table}`)
  }

  return { texts, extend, find, drop }
}

export type LogProjection = {
  readonly characters: number
  readonly counts: { readonly user: number; readonly assistant: number; readonly tool: number }
  readonly records: ReadonlyArray<RecallableEvent & { readonly recordedAt: number | null }>
}

type SavedRanking = { readonly token: string; readonly projection: LogProjection }

type Entry = {
  readonly ranking?: SavedRanking
  readonly index: ReturnType<typeof createIndex>
  readonly characters: number
}

const wholeThread = (id: ThreadId) => `whole:${id}`

const makeIndex = () => {
  const indexes = new Map<string, Entry>()
  const lock = Semaphore.makeUnsafe(1)
  let db: Database | undefined
  let slot = 0
  let retained = 0
  let projected = 0

  const clear = () => {
    indexes.clear()

    retained = 0

    projected = 0

    db?.close(true)

    db = undefined
  }

  const take = (key: string) => {
    const saved = indexes.get(key)

    if (saved) {
      indexes.delete(key)

      retained -= saved.characters

      projected -= saved.ranking?.projection.records.length ?? 0
    }

    return saved?.index
  }

  const evict = (characters: number, records: number) => {
    while (
      indexes.size >= 64 ||
      retained + characters > logCharacterLimit ||
      projected + records > 65_536
    ) {
      const oldest = indexes.keys().next()

      if (oldest.done) {
        break
      }

      take(oldest.value)?.drop()
    }
  }

  const reserve = (
    thread: ThreadId,
    rows: ReadonlyArray<string>,
    characters: number,
    ranking?: SavedRanking,
  ) => {
    const key = ranking ? wholeThread(thread) : thread
    let index = take(key)

    if (index && !index.texts.every((text, i) => text === rows[i])) {
      index.drop()

      index = undefined
    }

    const records = ranking?.projection.records.length ?? 0

    evict(characters, records)

    db ??= open()

    index ??= createIndex(db, ++slot)

    indexes.set(key, { index, characters, ...(ranking && { ranking }) })

    retained += characters

    projected += records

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
      ranking?: SavedRanking,
    ) {
      const index = yield* attempt(() => reserve(thread, rows, characters, ranking))

      while (index.texts.length < rows.length) {
        yield* attempt(() => index.extend(rows))

        yield* Effect.yieldNow
      }

      return yield* attempt(() => index.find.all(query, limit))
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

  const cached = (id: ThreadId, token: string) => {
    const ranking = indexes.get(wholeThread(id))?.ranking

    return ranking?.token === token ? ranking.projection : undefined
  }

  return { clear, search, cached }
}

export const makeThreadLogIndex = Effect.acquireRelease(Effect.sync(makeIndex), (index) =>
  Effect.sync(index.clear),
)
