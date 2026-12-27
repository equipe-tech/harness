import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Effect, FileSystem } from 'effect'

import { makeRecording } from './recorded-worker.ts'
import { loadTrace } from './writer-trace.ts'

const threadId = ThreadId.make('thread')

const event = {
  _tag: 'CellEnded',
  cellId: CellId.make('cell'),
  runId: RunId.make('run'),
  status: 'Completed',
} as const

const fixture = (
  run: (recording: ReturnType<typeof makeRecording>, output: string) => Promise<void>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const filename = join(directory, 'source.sqlite')
    const output = join(directory, 'capture.sqlite')

    using db = new Database(filename)

    db.run('CREATE TABLE saved (name TEXT)')

    yield* Effect.promise(() => run(makeRecording(filename, output), output))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

const publish = (recording: ReturnType<typeof makeRecording>) =>
  recording.publish.pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise)

const endedTurn = (recording: ReturnType<typeof makeRecording>, id: number) => {
  const events = [{ _tag: 'RunEnded', runId: RunId.make(String(id)) } as const]

  recording.sent({ _tag: 'Append', id, group: [{ threadId, events, recordedAt: 7 }] })

  recording.received({
    _tag: 'Append',
    id,
    value: [
      { _tag: 'Committed', receipts: [{ sequence: ThreadSequence.make(id), recordedAt: 7 }] },
    ],
  })
}

test.each(['Completed', 'Interrupted'] as const)(
  'a later stop change cannot rewrite a %s cell',
  (status) =>
    fixture(async (recording, output) => {
      const stop = new SharedArrayBuffer(4)
      const cell = { _tag: 'Commit', writes: [], stop } as const

      endedTurn(recording, 1)

      recording.sent({
        _tag: 'Append',
        id: 2,
        group: [{ threadId, events: [event], recordedAt: 7, cell }],
      })

      Atomics.store(new Int32Array(stop), 0, status === 'Completed' ? 1 : 0)

      recording.received({
        _tag: 'Append',
        id: 2,
        value: [
          {
            _tag: 'Committed',
            receipts: [
              {
                sequence: ThreadSequence.make(2),
                recordedAt: 7,
                cell: { _tag: 'Ended', event: { ...event, status } },
              },
            ],
          },
        ],
      })

      endedTurn(recording, 3)

      await publish(recording)

      expect(loadTrace(output).steps[1]).toMatchObject({
        group: [{ cell: { stopped: status === 'Interrupted' } }],
      })
    }),
)

test('an append-level worker error prevents publishing even when other turns completed', () =>
  fixture(async (recording, output) => {
    endedTurn(recording, 1)

    recording.sent({ _tag: 'Append', id: 2, group: [{ threadId, events: [event], recordedAt: 7 }] })

    recording.received({
      _tag: 'Error',
      id: 2,
      error: { message: 'aborted', operation: 'execute' },
    })

    endedTurn(recording, 3)

    await expect(publish(recording)).rejects.toThrow('append group failed')

    expect(Bun.file(output).size).toBe(0)
  }))

test('a snapshot created before close is not opened as a writer trace', () =>
  fixture(async (recording, output) => {
    endedTurn(recording, 1)

    endedTurn(recording, 2)

    using db = new Database(output)

    db.run('CREATE TABLE snapshot (value TEXT)')

    await expect(publish(recording)).rejects.toMatchObject({ reason: { _tag: 'AlreadyExists' } })

    expect(db.query("SELECT name FROM sqlite_schema WHERE type='table'").values()).toEqual([
      ['snapshot'],
    ])
  }))
