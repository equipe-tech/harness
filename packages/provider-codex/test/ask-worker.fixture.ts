import { dirname } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'

import { agentLoopLayer } from '../../agent-loop/src/agent-loop.fixture.ts'
import {
  backendLayer,
  execute,
  item,
  message,
  request,
  requestJson,
  sse,
  terminal,
} from '../src/provider-codex.fixture.ts'

const [database, stage] = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.String, Schema.Literals(['ask', 'answer'])]),
)(Bun.argv.slice(2))

const outgoing: Array<Schema.Json> = []

const provider = backendLayer((input) =>
  Effect.gen(function* () {
    outgoing.push(yield* requestJson(input))

    return sse(
      (stage === 'ask'
        ? item({
            type: 'function_call',
            name: 'ask',
            call_id: 'call_city',
            arguments: '{"questions":[{"question":"Which city?"}]}',
            status: 'completed',
          })
        : message('Booked the city.')) + terminal,
    )
  }),
)

const services = agentLoopLayer({
  provider,
  settings: request,
  store: database,
  directories: dirname(database),
})

const report = await execute(
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const { threadId } = request

    if (stage === 'ask') {
      yield* loop.submit(threadId, 'Help me choose a city.', 'Interrupt')
    } else {
      yield* loop.run(threadId)

      yield* loop.submit(threadId, 'Oslo', 'Interrupt', InputId.make('city-answer'))
    }

    yield* loop.run(threadId)

    const history = yield* store.read(threadId)

    return {
      outgoing,
      pending: projectPendingQuestion(history) ?? null,
      ended: history.findLast((event) => event._tag === 'RunEnded') ?? null,
    }
  }).pipe(Effect.provide(services)),
)

process.stdout.write(JSON.stringify(report))
