import { Database } from 'bun:sqlite'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type { MessageSchedule, ScheduledMessage } from '@harness/contracts/scheduled-message'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { makeThreadAuthority, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, DateTime, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, reply, run, tagged, threadProject } from './scenario.test-utils.ts'
import { ScheduledMessages } from './scheduled-messages.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

export const noon = Date.parse('2026-07-01T12:00:00Z')
export const minute = 60_000
export const messageId = '0b0f8a52-4f0e-4b43-9f5e-6f1f6a4f0c11'
export const everyMinute: MessageSchedule = { _tag: 'Interval', everyMs: minute }

export const scheduledProject = Effect.fnUntraced(function* (
  provider: ReturnType<typeof scriptedProvider> = scriptedProvider(
    Array.from({ length: 8 }, () => reply('Done.')),
  ),
) {
  const project = yield* threadProject
  const { database, directory, id } = project
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const catalog = yield* Layer.build(threadCatalogLayer(database))
  const models = yield* Effect.provide(ModelProvider, provider.layer)

  yield* TestClock.setTime(noon)

  const boot = Effect.gen(function* () {
    const authority = yield* makeThreadAuthority

    const execution = yield* Layer.build(
      threadExecutionLayer(
        database,
        authority,
        () => Layer.succeed(ModelProvider, models),
        Layer.succeedContext(catalog),
        directory,
      ).pipe(Layer.provide(BunServices.layer)),
    )

    const service = yield* Layer.build(
      ScheduledMessages.layer(database).pipe(
        Layer.provide([Layer.succeedContext(execution), ThreadCreation.readOnly]),
      ),
    ).pipe(
      Effect.provideService(
        ScheduledMessages.Zone,
        Effect.succeed(DateTime.zoneMakeNamedUnsafe('UTC')),
      ),
    )

    return {
      ...Context.get(service, ScheduledMessages),
      execution: Context.get(execution, ThreadExecution),
    }
  })

  const events = store.read(id)

  const prompts = Effect.map(events, (saved) =>
    tagged(saved, 'InputQueued').map(({ text }) => text),
  )

  const plan = (schedule: MessageSchedule, text = 'Check the build', thread: ThreadId = id) => ({
    id: messageId,
    thread,
    text,
    mentions: [],
    schedule,
  })

  const seed = (batch: ReadonlyArray<ThreadEventData>) => store.appendBatch(id, batch)

  const query = (statement: string, ...values: ReadonlyArray<string | number>) =>
    Effect.sync(() => {
      const sql = new Database(database)

      sql.query(statement).run(...values)

      sql.close()
    })

  return { ...project, provider, store, catalog, boot, events, prompts, plan, seed, query }
})

type Server = Effect.Success<Effect.Success<ReturnType<typeof scheduledProject>>['boot']>

export const reaches = (
  { list }: Pick<Server, 'list'>,
  done: (message: ScheduledMessage | undefined) => boolean,
) =>
  TestClock.withLive(
    pollUntil(
      Effect.map(list, ({ messages }) => messages[0]),
      done,
    ),
  )

export const timedRun = <A, E>(effect: Parameters<typeof run<A, E>>[0]) =>
  run(Effect.provide(effect, TestClock.layer()))

export const tick = TestClock.adjust('5 seconds')
