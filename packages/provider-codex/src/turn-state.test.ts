import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Option, Stream } from 'effect'

import {
  addAccount,
  backendLayer,
  execute,
  request,
  sse,
  terminal,
} from './provider-codex.fixture.ts'

const sentStates = async (
  requests: ReadonlyArray<ModelRequest>,
  respond: (index: number) => Response,
) => {
  const sent: Array<string | null> = []

  const backend = backendLayer((incoming) =>
    Effect.sync(() => respond(sent.push(incoming.headers.get('x-codex-turn-state')))),
  )

  await execute(
    Effect.gen(function* () {
      yield* addAccount('acct-other')

      const provider = yield* ModelProvider

      for (const input of requests) {
        yield* provider.stream(input).pipe(Stream.runDrain, Effect.ignore)
      }
    }).pipe(Effect.provide(backend)),
  )

  return sent
}

const withState = (state: string, response = sse(terminal)) => {
  response.headers.set('x-codex-turn-state', state)

  return response
}

const nextRun = { ...request, runId: RunId.make('next-run') }

test('repeats the first turn state only within its thread, run and account', async () => {
  const otherThread = { ...request, threadId: ThreadId.make('other-thread') }
  const otherAccount = { ...request, account: Option.some('acct-other') }

  expect(
    await sentStates(
      [request, request, request, otherThread, request, nextRun, nextRun, otherAccount],
      (index) => withState(`state-${index}`),
    ),
  ).toEqual([null, 'state-1', 'state-1', null, 'state-1', null, 'state-6', null])
})

test('ignores the turn state of a rejected request', async () => {
  expect(
    await sentStates([request, request, request], (index) =>
      index === 1
        ? withState('rejected', new Response('{}', { status: 503 }))
        : withState(`state-${index}`),
    ),
  ).toEqual([null, null, 'state-2'])
})
