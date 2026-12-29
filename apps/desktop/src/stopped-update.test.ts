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
  'thread_events_delivery_settled_case',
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

const cachedBytes = 64 * 1024 * 1024
const spilledBytes = 8 * 1024 * 1024

const within = <A>(run: () => Promise<A>) =>
  Effect.runPromise(Effect.tryPromise(run).pipe(Effect.timeout('15 seconds')))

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

  db.run('CREATE TABLE held (bytes BLOB)')

  db.run(`CREATE TRIGGER hold_update BEFORE INSERT ON thread_projection_revisions
    BEGIN INSERT INTO held VALUES (zeroblob(${cachedBytes + 4 * spilledBytes})); SELECT total FROM slow; END`)
}

const releaseUpdate = (database: string) => {
  using db = new Database(database)

  db.run('DROP TRIGGER hold_update')

  db.run('DROP VIEW slow')

  db.run('DROP TABLE held')
}

const updateHeld = (database: string) =>
  Effect.runPromise(
    pollUntil(
      Effect.sync(() => Bun.file(`${database}-wal`).size),
      (size) => size > spilledBytes,
    ).pipe(Effect.timeout('15 seconds')),
  )

const quote = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`

const prepare = async (home: string) => {
  const database = join(home, 'threads.sqlite')
  const variables = { HOME: home, HARNESS_DATABASE: database, HARNESS_PORT: '0' }

  const assignments = Object.entries(variables).map(([name, value]) => `${name}=${quote(value)}`)

  const command = [process.execPath, '--no-env-file', join(import.meta.dir, 'sidecar.ts')]
  const server = join(home, 'harness-server')

  await Bun.write(
    server,
    `#!/bin/sh\nexport ${assignments.join(' ')}\nexec ${command.map(quote).join(' ')} "$@"\n`,
  )

  await chmod(server, 0o755)

  return { database, resources: home, command, env: { ...process.env, ...variables } }
}

type Prepared = Awaited<ReturnType<typeof prepare>>

const nextReply = async (messages: ReturnType<typeof launchRuntime>['messages']) =>
  readReply((await within(() => messages.next())).value)

const settledReply = async (messages: ReturnType<typeof launchRuntime>['messages']) => {
  let reply = await nextReply(messages)

  while ('updating' in reply) {
    reply = await nextReply(messages)
  }

  return reply
}

const runDesktop = async ({ database, resources }: Prepared, updating: boolean) => {
  let forced = false

  const runtime = launchRuntime(
    () => {},
    resources,
    (kill) =>
      schedule(() => {
        forced = true

        kill()
      }, 10_000),
  )

  try {
    await within(runtime.profile)

    runtime.request('connect')

    const reply = await (updating ? nextReply : settledReply)(runtime.messages)

    if (updating) {
      await updateHeld(database)
    }

    return { reply, clean: await runtime.stop(updating, true), forced }
  } finally {
    await runtime.stop(false, false)
  }
}

const signalService =
  (signal: 'SIGTERM' | 'SIGKILL') =>
  async ({ command, database, env }: Prepared) => {
    const service = Bun.spawn([...command, 'server', '--quiet'], {
      env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })

    try {
      await updateHeld(database)

      service.kill(signal)

      await within(() => service.exited)

      return { code: service.exitCode, signal: service.signalCode }
    } finally {
      service.kill('SIGKILL')

      await service.exited
    }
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

    const runs = {
      quit: interrupt('quit', (prepared) => runDesktop(prepared, true)),
      terminated: interrupt('terminated', signalService('SIGTERM')),
      killed: interrupt('killed', signalService('SIGKILL')),
    }

    await Promise.allSettled(Object.values(runs))

    return runs
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

let observed: Awaited<ReturnType<typeof observe>>

beforeAll(async () => {
  observed = await observe()
}, 40_000)

const intact = { integrity: [['ok']], events: history }

const recovered = {
  interrupted: { ...intact, indexes: [] },
  reopened: { reply: { owned: true }, clean: true, forced: false },
  completed: { ...intact, indexes: updatedIndexes },
}

test('quitting during a history update stops the server by itself and the next launch completes it', async () => {
  expect(await observed.quit).toEqual({
    ...recovered,
    stopped: { reply: { updating: true }, clean: true, forced: false },
  })
})

test('a service manager stops the server during a history update and the next launch completes it', async () => {
  expect(await observed.terminated).toEqual({ ...recovered, stopped: { code: 130, signal: null } })
})

test('killing the service during a history update keeps the history and the next launch completes it', async () => {
  expect(await observed.killed).toEqual({
    ...recovered,
    stopped: { code: null, signal: 'SIGKILL' },
  })
})
