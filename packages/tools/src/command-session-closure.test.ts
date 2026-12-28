import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, FileSystem } from 'effect'

import { closeLostCommandSessions } from './command-session-closure.ts'
import { CommandSessions } from './command-sessions.ts'

const id = ThreadId.make('recipient')
const bound = RunId.make('bound')
const changed = RunId.make('changed')
const later = RunId.make('later')
const command = 900_001

const input = {
  _tag: 'InputQueued',
  text: 'Next',
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
} as const

const history: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'CommandSessionOpened',
    runId: bound,
    sessionId: command,
    background: {
      id: command,
      name: 'Deploy',
      command: 'true',
      completion: 'resume',
      status: 'running',
      startedAt: 1,
      lastLine: '',
    },
  },
  { _tag: 'RunEnded', runId: bound },
  {
    ...input,
    inputId: InputId.make('outcome:own'),
    origin: { thread: ThreadId.make('peer'), request: InputId.make('own'), kind: 'Outcome' },
  },
  { _tag: 'ProviderAccountChanged', runId: changed },
  {
    _tag: 'RunEnded',
    runId: changed,
    failure: { reason: 'AccountChanged', message: 'The account changed.' },
  },
  { ...input, inputId: InputId.make('next') },
  { _tag: 'InputAccepted', inputId: InputId.make('next'), runId: later },
  { _tag: 'RunEnded', runId: later },
]

test('an outcome queued before an account change does not close a command whose follow-up is owed', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* store.appendBatch(id, history)

      expect(yield* store.backgroundWaits(id)).toMatchObject([{ id: command, ready: true }])
      expect(yield* closeLostCommandSessions(id, new Map([[command, bound]]))).toBe(false)
      expect(yield* store.read(id)).toHaveLength(history.length)
    }).pipe(Effect.provide([ThreadStore.sqlite(filename), CommandSessions.layer]))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
