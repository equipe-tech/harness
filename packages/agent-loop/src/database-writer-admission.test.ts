import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { makeWriterAdmission } from './database-writer-admission.ts'

const query = {
  _tag: 'Query',
  id: 1,
  text: 'SELECT 1',
  params: [],
  safeIntegers: false,
} as const

test('commits outside WAL and statements after an append still wait for other connections', async () => {
  using db = new Database(':memory:')
  const timeout = () => db.query('PRAGMA busy_timeout').values()

  db.run('PRAGMA busy_timeout = 5000')

  await makeWriterAdmission(db, false).begin()

  expect(timeout()).toEqual([[5000]])

  db.run('COMMIT')

  const wal = makeWriterAdmission(db, true)

  await wal.begin()

  db.run('COMMIT')

  wal.prepare(query)

  expect(timeout()).toEqual([[5000]])
})
