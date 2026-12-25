import { Database } from 'bun:sqlite'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { Context, Effect, Layer, Schema } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { makeThreadLifecycle } from './thread-lifecycle.ts'
import { makeThreadAuthority } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

export const run = <E>(scenario: Effect.Effect<void, E, Scope.Scope>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const read = Schema.decodeUnknownSync(
  Schema.Struct({ lifecycle: Schema.fromJsonString(ThreadLifecycle) }),
)

export const saved = (filename: string, id: ThreadId) => {
  using db = new Database(filename, { readonly: true })

  return read(db.query('SELECT lifecycle FROM threads WHERE id = ?').get(id)).lifecycle
}

export const fixture = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject
  const id = yield* catalog.create(thread)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)
  const { origin: _, ...settings } = thread
  const peer = () => catalog.create(settings)
  const authority = yield* makeThreadAuthority
  const { change, wakeDue } = makeThreadLifecycle(filename, authority)

  return { authority, catalog, filename, id, store, change, wakeDue, peer }
})

export const runId = RunId.make('run')
export const inputId = InputId.make('input')
export const toolCallId = ToolCallId.make('call')
export const accepted = { _tag: 'InputAccepted', inputId, runId } as const
export const ended = { _tag: 'RunEnded', runId } as const
export const failure = { reason: 'UsageLimitReached', message: 'Paused' } as const

export const queued = {
  _tag: 'InputQueued',
  inputId,
  text: 'Next',
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
} as const

export const snooze = { _tag: 'Snooze', until: null, wakeOnResult: false } as const

export const complete = (id: ThreadId, sequence = 0, revision: string | null = null) =>
  ({ id, sequence, revision, change: { _tag: 'Complete' } }) as const
