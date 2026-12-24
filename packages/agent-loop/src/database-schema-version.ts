import type { Database } from 'bun:sqlite'

export const readSchemaVersion = (db: Database): number =>
  db.query<{ readonly schema_version: number }, []>('PRAGMA schema_version').get()
    ?.schema_version ?? 0
