import { Database } from 'bun:sqlite'
import { appendFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { defineTool, ToolRegistry } from '@harness/agent-loop/tool-registry'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { makeWorkTools } from '@harness/tools/work-tools'
import { Context, Effect, Fiber, Layer, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { exec, scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { delayedReply } from '../../../packages/agent-loop/src/database-reply.fixture.ts'
import {
  crashDatabase,
  reportCrash,
} from '../../../packages/agent-loop/src/process-crash.test-utils.ts'
import { run } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import type { ThreadTail } from './thread-outputs.ts'

export const durablePrefix = (database: string, id: ThreadId) => {
  using db = new Database(database, { readonly: true })

  return db
    .query(`SELECT sequence, json_extract(payload, '$._tag') FROM thread_events
    WHERE thread_id = ? ORDER BY sequence`)
    .values(id)
}

export const appendRequest = (id: ThreadId) => ({
  id,
  inputId: InputId.make('append'),
  text: 'Write once.',
})

export const appendCall = exec('write', 'await tools.append({})')

export const appendingServer = (
  database: string,
  provider: ReturnType<typeof scriptedProvider>,
  result: Effect.Effect<string> = Effect.succeed('saved'),
) =>
  Effect.gen(function* () {
    const authority = yield* makeThreadAuthority

    const append = defineTool({
      name: 'append',
      description: 'Append a record.',
      lockMode: 'exclusive',
      inputSchema: Schema.Struct({}),
      outputSchema: Schema.String,
      run: (_, { threadId, runId, toolCallId, nested }) =>
        Effect.sync(() => {
          using reader = new Database(database, { readonly: true })

          const starts = reader
            .query(`
              SELECT sequence, json_extract(payload, '$.runId'), json_extract(payload, '$.toolCallId'),
                json_extract(payload, '$.nested.cellId')
              FROM thread_events
              WHERE thread_id = ? AND json_extract(payload, '$._tag') = 'ToolCallStarted'
              ORDER BY sequence
            `)
            .values(threadId)

          appendFileSync(
            `${database}.log`,
            JSON.stringify({
              runId,
              toolCallId,
              cellId: nested?.cellId,
              published: execution.tail(threadId)?.sequence,
              starts,
            }),
          )
        }).pipe(Effect.andThen(result)),
    })

    const loop = AgentLoop.make().pipe(
      Effect.provideServiceEffect(ToolRegistry, makeWorkTools(append)),
    )

    const layer = threadExecutionLayer(
      database,
      authority,
      () => provider.layer,
      undefined,
      dirname(database),
      undefined,
      loop,
    )

    const execution: ThreadExecution['Service'] = Context.get(
      yield* Layer.build(layer),
      ThreadExecution,
    )

    return execution
  })

const replies = ['InputQueued', 'InputAccepted', 'ItemCompleted', 'ToolCallStarted'] as const
const boundary = Schema.Literals([...replies, 'Effect'])

const beforeReply = (tail: ThreadTail | undefined, requests: number) => ({
  published: tail?.sequence ?? 0,
  draft: tail?.uncommitted?.drafts[0]?.text ?? null,
  requests,
})

if (import.meta.main) {
  const [id, until] = Schema.decodeUnknownSync(Schema.Tuple([ThreadId, boundary]))(
    Bun.argv.slice(3),
  )

  const database = crashDatabase()

  const draft = { _tag: 'TextDelta', text: 'unfinished', itemIndex: 1 } as const

  const provider = scriptedProvider([
    () => Stream.make(draft, appendCall).pipe(Stream.concat(Stream.never)),
  ])

  await run(
    Effect.gen(function* () {
      const reply = yield* delayedReply

      const kill = Effect.sync(() => process.kill(process.pid, 'SIGKILL')).pipe(
        Effect.andThen(Effect.never),
      )

      yield* Effect.gen(function* () {
        const execution = yield* appendingServer(
          database,
          provider,
          until === 'Effect' ? kill : undefined,
        )

        const send = execution
          .submit(appendRequest(id))
          .pipe(
            Effect.andThen(Stream.runDrain(execution.follow({ id, after: 0, resume: false }))),
            Effect.andThen(Effect.die(`Execution ended before ${until}.`)),
          )

        if (until === 'Effect') {
          return yield* send.pipe(Effect.provide(TestClock.layer()))
        }

        reply.hold('Append')

        const submitting = yield* Effect.forkScoped(send)

        for (const phase of replies) {
          const release = yield* Effect.raceFirst(reply.next, Fiber.join(submitting))

          if (phase === until) {
            reportCrash(database, beforeReply(execution.tail(id), provider.requests.length))

            return yield* kill
          }

          release()

          reply.hold('Append')
        }
      }).pipe(Effect.scoped, Effect.provide(residentDatabaseWorkers(database, reply.start)))
    }),
  )
}
