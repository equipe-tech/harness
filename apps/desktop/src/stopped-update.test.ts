import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Schema } from 'effect'

import { pollUntil } from '../../../packages/tools/src/state-poll.test-utils.ts'
import { launchRuntime } from './packaged-runtime.ts'
import { schedule } from './startup-deadline.ts'

const updatedIndexes = [
  'thread_events_delivery_settled',
  'thread_events_requests',
  'thread_events_workspace_waits',
]

const history = [
  ['thread', 1, '{"_tag":"InputWithdrawn","inputId":"first"}'],
  ['thread', 2, '{"_tag":"RunEnded","runId":"run"}'],
]

const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ updating: Schema.Boolean }),
      Schema.Struct({ owned: Schema.Boolean }),
    ]),
  ),
)

const inspect = (database: string) => {
  using db = new Database(database)

  return {
    integrity: db.query('PRAGMA integrity_check').values(),
    events: db.query('SELECT thread_id, sequence, payload FROM thread_events').values(),
    indexes: db
      .query(
        `SELECT name FROM sqlite_schema
         WHERE name IN (${updatedIndexes.map((name) => `'${name}'`).join(', ')}) ORDER BY name`,
      )
      .values()
      .flat(),
  }
}

const saveEarlierHistory = (database: string) => {
  using db = new Database(database)

  const insert = db.query(
    'INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)',
  )

  for (const event of history) {
    insert.run(...event)
  }

  for (const index of updatedIndexes) {
    db.run(`DROP INDEX ${index}`)
  }
}

const holdUpdate = (database: string) => {
  using db = new Database(database)

  db.run(`CREATE VIEW slow AS
    WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 3000000000)
    SELECT count(*) AS total FROM n`)

  db.run(`CREATE TRIGGER hold_update BEFORE INSERT ON thread_projection_revisions
    BEGIN SELECT total FROM slow; END`)
}

const releaseUpdate = (database: string) => {
  using db = new Database(database)

  db.run('DROP TRIGGER hold_update')

  db.run('DROP VIEW slow')
}

const holdsWriteLock = (database: string) => {
  using db = new Database(database)

  db.run('PRAGMA busy_timeout = 500')

  try {
    db.run('BEGIN IMMEDIATE')

    db.run('ROLLBACK')

    return false
  } catch {
    return true
  }
}

const prepare = async (home: string) => {
  const database = join(home, 'threads.sqlite')
  const variables = { HOME: home, HARNESS_DATABASE: database, HARNESS_PORT: '0' }

  const assignments = Object.entries(variables).map(([name, value]) => `${name}='${value}'`)

  const command = [process.execPath, '--no-env-file', join(import.meta.dir, 'sidecar.ts')]
  const server = join(home, 'harness-server')

  await Bun.write(
    server,
    `#!/bin/sh\nexport ${assignments.join(' ')}\nexec ${command.map((part) => `'${part}'`).join(' ')} "$@"\n`,
  )

  await chmod(server, 0o755)

  return { database, resources: home, command, env: { ...process.env, ...variables } }
}

type Prepared = Awaited<ReturnType<typeof prepare>>

const openDesktop = async ({ resources }: Prepared) => {
  let forced = false

  const runtime = launchRuntime(
    () => {},
    resources,
    (kill) =>
      schedule(() => {
        forced = true

        kill()
      }, 15_000),
  )

  await runtime.profile()

  runtime.request('connect')

  return {
    reply: async () => readReply((await runtime.messages.next()).value),
    stop: async (updating: boolean) => ({ clean: await runtime.stop(updating), forced }),
  }
}

const runDesktop = async (prepared: Prepared, updating: boolean) => {
  const desktop = await openDesktop(prepared)

  return { reply: await desktop.reply(), ...(await desktop.stop(updating)) }
}

const signalService = (signal: 'SIGTERM' | 'SIGKILL') => async (prepared: Prepared) => {
  const service = Bun.spawn([...prepared.command, 'server', '--quiet'], {
    env: prepared.env,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    timeout: 25_000,
    killSignal: 'SIGKILL',
  })

  await Effect.runPromise(
    pollUntil(
      Effect.sync(() => holdsWriteLock(prepared.database)),
      (held) => held,
    ).pipe(Effect.timeout('30 seconds')),
  )

  service.kill(signal)

  await service.exited

  return { code: service.exitCode, signal: service.signalCode }
}

const observe = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-')))

  try {
    const saved = await prepare(root)

    await runDesktop(saved, false)

    saveEarlierHistory(saved.database)

    holdUpdate(saved.database)

    const interrupt = async <A>(name: string, stop: (prepared: Prepared) => Promise<A>) => {
      const home = join(root, name)

      await mkdir(home, { mode: 0o700 })

      const prepared = await prepare(home)

      await copyFile(saved.database, prepared.database)

      const stopped = await stop(prepared)

      const interrupted = inspect(prepared.database)

      releaseUpdate(prepared.database)

      const reopened = await runDesktop(prepared, false)

      return { stopped, interrupted, reopened, completed: inspect(prepared.database) }
    }

    const [quit, terminated, killed] = await Promise.all([
      interrupt('quit', (prepared) => runDesktop(prepared, true)),
      interrupt('terminated', signalService('SIGTERM')),
      interrupt('killed', signalService('SIGKILL')),
    ])

    return { quit, terminated, killed }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

let observed: Awaited<ReturnType<typeof observe>>

beforeAll(async () => {
  observed = await observe()
})

const intact = { integrity: [['ok']], events: history }

const recovered = {
  interrupted: { ...intact, indexes: [] },
  reopened: { reply: { owned: true }, clean: true, forced: false },
  completed: { ...intact, indexes: updatedIndexes },
}

test('quitting during a history update stops the server by itself and the next launch completes it', () => {
  expect(observed.quit).toEqual({
    ...recovered,
    stopped: { reply: { updating: true }, clean: true, forced: false },
  })
})

test('a service manager stops the server during a history update and the next launch completes it', () => {
  expect(observed.terminated).toEqual({ ...recovered, stopped: { code: 130, signal: null } })
})

test('killing the service during a history update keeps the history and the next launch completes it', () => {
  expect(observed.killed).toEqual({ ...recovered, stopped: { code: null, signal: 'SIGKILL' } })
})
