import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Option } from 'effect'

import { run, startedInput, threadProject } from './scenario.test-utils.ts'
import { prepareAttempt, storedThread } from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import { makeContinuations } from './thread-continuations.ts'
import { fails } from './thread-requests.events.fixture.ts'

test('a wake saved for a message does nothing once another attempt took that message', () =>
  run(
    Effect.gen(function* () {
      const { id, database } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const thread = Option.getOrThrow(yield* storedThread(database, id))
      const scheduled: Array<Attempt> = []
      const runId = RunId.make('private')

      const message = {
        _tag: 'InputQueued',
        inputId: InputId.make('next'),
        text: 'Change plans.',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      } as const

      const { resume } = makeContinuations(
        (attempt) => Effect.sync(() => scheduled.push(attempt)),
        new Map(),
      )

      yield* resume(id, 'Message')

      const saved = yield* Effect.fromNullishOr(scheduled[0])
      const ready = prepareAttempt(database, { ...thread, id }, saved, Effect.void)

      yield* store.appendBatch(id, [...startedInput(InputId.make('dm'), runId), fails(runId)])

      expect(yield* ready).toBe(false)

      yield* store.append(id, message)

      expect(yield* ready).toBe(true)
    }),
  ))
