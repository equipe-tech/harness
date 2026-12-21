import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const history = (snapshot: string) => {
  using db = new Database(snapshot, { readwrite: true, create: false })

  return db
    .query<{ id: string; payload: string; tag: string; text: string | null }, []>(
      `SELECT thread_id AS id, payload, json_extract(payload, '$._tag') AS tag,
     json_extract(payload, '$.text') AS text FROM thread_events
     WHERE json_extract(payload, '$._tag') IN ('InputQueued', 'RunEnded')
     ORDER BY thread_id, sequence`,
    )
    .all()
}

const group = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const run = Effect.fnUntraced(function* (...args: ReadonlyArray<string>) {
    const code = yield* spawner.exitCode(
      ChildProcess.make(
        process.execPath,
        [
          join(import.meta.dir, 'benchmark-agent-loop.ts'),
          '--tool',
          'simulated',
          '--threads',
          '2',
          '--turns',
          '1',
          '--snapshot-dir',
          directory,
          ...args,
        ],
        { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' },
      ),
    )

    if (code !== 0) {
      return yield* Effect.die(new Error(`Group benchmark exited with ${code}`))
    }
  })

  const snapshot = join(directory, 'agent-loop-simulated-2-threads-2.sqlite')

  yield* run()

  yield* run('--resume', snapshot)

  return {
    before: history(snapshot),
    after: history(join(directory, 'agent-loop-simulated-4-threads-2.sqlite')),
  }
})

let observed: Effect.Success<typeof group>

beforeAll(async () => {
  observed = await group.pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('resuming a group preserves saved turns and appends the next prompts for each actor', () => {
  for (const actor of [
    '0b3f7c1e-5a2d-4e8f-9c61-7d2a4b6e8f10',
    '0b3f7c1e-5a2d-4e8f-9c61-000000000001',
  ]) {
    const saved = observed.before.filter(({ id }) => id === actor)
    const resumed = observed.after.filter(({ id }) => id === actor)

    expect(saved).toHaveLength(4)
    expect(resumed.slice(0, 4)).toEqual(saved)
    expect(resumed).toHaveLength(8)

    for (const turn of [1, 2, 3, 4]) {
      expect(resumed[2 * turn - 2]?.text).toStartWith(`Thread ${actor}. Turn ${turn}:`)
      expect(resumed[2 * turn - 1]?.tag).toBe('RunEnded')
    }
  }
})
