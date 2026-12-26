import type { Database, SQLQueryBindings, Statement } from 'bun:sqlite'

import type { InsertAttempt } from './insert-attempts.ts'
import { removeIndexHints } from './thread-event-schema.ts'

export type Record = (measure: string, nanoseconds: number) => void

type StatementObserver = {
  readonly record: Record
  readonly attempted?: (attempt: InsertAttempt) => void
}

const statementKinds = [
  { kind: 'max', pattern: /^\s*SELECT COALESCE\(MAX\(sequence\)/iu },
  { kind: 'insert', pattern: /^\s*INSERT INTO thread_events\b/iu },
  { kind: 'savepoint', pattern: /^\s*SAVEPOINT\b/iu },
  { kind: 'release', pattern: /^\s*RELEASE\b/iu },
  { kind: 'rollback_to', pattern: /^\s*ROLLBACK TO\b/iu },
  { kind: 'commit', pattern: /^\s*COMMIT\b/iu },
]

const statementKind = (sql: string) =>
  statementKinds.find(({ pattern }) => pattern.test(sql))?.kind ?? 'auxiliary'

export const observeDatabase = (db: Database, hints: boolean) => {
  const query = db.query.bind(db)
  const texts = new Map<string, string>()
  const instrumented = new WeakSet<Statement>()
  let observer: StatementObserver | undefined

  const observe = <A>(kind: string, run: () => A) => {
    if (observer === undefined) {
      return run()
    }

    const { record } = observer
    const started = Bun.nanoseconds()

    try {
      return run()
    } finally {
      record(kind, Bun.nanoseconds() - started)
    }
  }

  const observeInsert = <A>(threadId: string, run: () => A) => {
    let failed = true

    try {
      const result = observe('insert', run)

      failed = false

      return result
    } finally {
      observer?.attempted?.({ threadId, failed })
    }
  }

  const instrument = <Row, Params extends Array<SQLQueryBindings>>(
    statement: Statement<Row, Params>,
    kind: string,
  ) => {
    const run = statement.run.bind(statement)
    const get = statement.get.bind(statement)
    const all = statement.all.bind(statement)

    statement.run = (...params: Params) =>
      kind === 'insert'
        ? observeInsert(String(params[0]), () => run(...params))
        : observe(kind, () => run(...params))

    statement.get = (...params: Params) => observe(kind, () => get(...params))

    statement.all = (...params: Params) => observe(kind, () => all(...params))
  }

  const sqlText = (sql: string) => {
    const text = texts.get(sql) ?? (hints ? sql : removeIndexHints(sql))

    texts.set(sql, text)

    return text
  }

  db.query = <Row, Params extends SQLQueryBindings | Array<SQLQueryBindings>>(sql: string) => {
    const text = sqlText(sql)

    if (observer === undefined) {
      return query<Row, Params>(text)
    }

    const kind = statementKind(text)
    const statement = observe(`${kind}_prepare`, () => query<Row, Params>(text))

    if (!instrumented.has(statement)) {
      instrument(statement, kind)

      instrumented.add(statement)
    }

    return statement
  }

  return (next: StatementObserver | undefined) => {
    observer = next
  }
}

export type WatchStatements = ReturnType<typeof observeDatabase>
