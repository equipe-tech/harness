import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Option } from 'effect'

import type { WorkerInbound, WorkerResponse } from './database-protocol.ts'
import { instructionLoader } from './directory-instructions.ts'
import { firstRequest } from './response-recovery.ts'
import { makeModelRequest } from './run-request.ts'
import { stagedThreadScenario } from './staged-thread.fixture.ts'
import { ToolWorkingDirectory } from './tool-registry.ts'

const id = ThreadId.make('launch')
const runId = RunId.make('active')
const accepted = { _tag: 'InputAccepted', inputId: InputId.make('start'), runId } as const

const fact = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId: ToolCallId.make('read'),
  outcome: { _tag: 'Completed', content: 'view' },
} as const

const launch = (reply: 'Ready' | 'Held' | 'Idle') => {
  const arrived = Deferred.makeUnsafe<() => void>()
  const sent: Array<string> = []

  class Writer extends Worker {
    override postMessage(request: WorkerInbound) {
      super.postMessage(request)

      if (request._tag === 'Append') {
        sent.push(
          request.group.flatMap((write) => write.events.map((event) => event._tag)).join('+'),
        )
      }
    }
  }

  return stagedThreadScenario(
    (store) =>
      Effect.gen(function* () {
        yield* store.own(id)

        yield* store.readForRun(id)

        const load = yield* instructionLoader(
          store,
          ToolWorkingDirectory.fixed('/project'),
          () => [],
        )

        const prepare = makeModelRequest(
          store,
          { model: 'stub', thinking: 'low', speed: 'fast', systemPrompt: '' },
          Option.none(),
          { tools: [], fileOperations: () => [], hasRecall: false },
          undefined,
          { initial: Effect.succeed(undefined), fallback: () => Effect.succeed(undefined) },
          load,
          () =>
            Effect.sync(() => {
              sent.push('memory')

              return undefined
            }),
        )

        const prior =
          reply === 'Idle'
            ? undefined
            : yield* Effect.andThen(store.stage(id, [accepted]), Deferred.await(arrived))

        yield* store.stage(id, [fact])

        const history = yield* store.readForRun(id)

        if (prior && reply === 'Ready') {
          queueMicrotask(prior)
        }

        const next = prepare(id, runId, history, [], firstRequest)

        if (prior && reply === 'Held') {
          const preparing = yield* Effect.forkChild(next, { startImmediately: true })

          preparing.currentDispatcher.flush()

          prior()

          yield* Fiber.join(preparing)
        } else {
          yield* next
        }

        yield* store.settle(id)

        return sent
      }),
    (url, readonly) => {
      if (readonly) {
        return new Worker(url)
      }

      const worker = new Writer(url)

      worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
        if (reply !== 'Idle' && event.data._tag === 'Append' && !Deferred.isDoneUnsafe(arrived)) {
          event.stopImmediatePropagation()

          Deferred.doneUnsafe(
            arrived,
            Effect.succeed(() => {
              sent.push('reply')

              worker.dispatchEvent(new MessageEvent('message', { data: event.data }))
            }),
          )
        }
      })

      return worker
    },
  )
}

test('request preparation dispatches queued facts after a ready receipt and before memory', async () => {
  expect(await launch('Ready')).toEqual(['InputAccepted', 'reply', 'ToolCallFinished', 'memory'])
})

test('preparation does not wait for a late receipt or pipeline past it', async () => {
  expect(await launch('Held')).toEqual(['InputAccepted', 'memory', 'reply', 'ToolCallFinished'])
})

test('request preparation dispatches queued facts immediately on an idle writer', async () => {
  expect(await launch('Idle')).toEqual(['ToolCallFinished', 'memory'])
})
