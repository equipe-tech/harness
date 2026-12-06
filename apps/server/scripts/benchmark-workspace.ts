import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Console, Effect, FileSystem, Redacted } from 'effect'

import { previewProjectFolders } from '../src/preview-workspace.ts'
import { serveWorkspace } from '../src/server.ts'
import { localWorkspace } from '../src/workspace.ts'

const threadCount = 200
const eventsPerThread = 2000

const seed = (filename: string) => {
  using database = new Database(filename)

  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE thread_events (
      thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
    ) WITHOUT ROWID;
  `)

  const insertThread = database.prepare(
    "INSERT INTO threads VALUES (?, '/project', 'gpt-6.2-sol', 'medium', 0)",
  )

  const insertEvent = database.prepare('INSERT INTO thread_events VALUES (?, ?, ?, ?)')

  database.transaction(() => {
    for (let thread = 0; thread < threadCount; thread += 1) {
      const id = `thread-${thread}`

      insertThread.run(id)

      for (let index = 0; index < eventsPerThread; index += 1) {
        const runId = `run-${Math.floor(index / 10)}`
        const inputId = `input-${runId}`
        const offset = index % 10

        const payload =
          offset === 0
            ? {
                _tag: 'InputQueued',
                attachments: [],
                inputId,
                text: 'Review this change.',
                delivery: 'Interrupt',
              }
            : offset === 1
              ? { _tag: 'InputAccepted', inputId, runId }
              : offset === 9
                ? { _tag: 'RunEnded', runId }
                : {
                    _tag: 'ItemCompleted',
                    runId,
                    responseId: `response-${runId}`,
                    item: { _tag: 'AssistantText', text: 'I found one change worth checking.' },
                  }

        insertEvent.run(id, index + 1, JSON.stringify(payload), index + 1)
      }
    }
  })()

  const count = database.query('SELECT COUNT(*) FROM thread_events').values()

  if (count[0]?.[0] !== threadCount * eventsPerThread) {
    throw new Error('Incorrect fixture size')
  }
}

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-workspace-bench-' })
  const filename = join(directory, 'threads.sqlite')
  const token = crypto.randomUUID()

  seed(filename)

  const { url } = yield* serveWorkspace({
    port: 0,
    token: Redacted.make(token),
    workspace: localWorkspace(filename),
    folders: previewProjectFolders,
  })

  const samples: Array<number> = []

  for (let index = 0; index < 7; index += 1) {
    const sample = yield* Effect.promise(async () => {
      const start = performance.now()

      const result = await fetch(new URL(workspaceRpcPath, url), {
        method: 'POST',
        headers: {
          Origin: url.origin,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          _tag: 'Request',
          id: String(index),
          tag: 'GetWorkspace',
          payload: null,
          headers: [],
        }),
      })

      const body = await result.text()

      const duration = performance.now() - start
      const done = Array.from(body.matchAll(/"status":"Done"/g)).length

      if (!result.ok || !body.includes('"_tag":"Success"') || done !== threadCount) {
        throw new Error(
          `Unexpected GetWorkspace response (${result.status}): ${body.slice(0, 250)}`,
        )
      }

      return duration
    })

    if (index >= 2) {
      samples.push(sample)
    }
  }

  yield* Console.log(
    JSON.stringify({
      threads: threadCount,
      eventsPerThread,
      requests: samples.length,
      milliseconds: samples,
    }),
  )
})

await Effect.runPromise(benchmark.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
