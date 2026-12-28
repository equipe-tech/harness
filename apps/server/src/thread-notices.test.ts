import { expect, test } from 'bun:test'
import { join } from 'node:path'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, FileSystem, Stream } from 'effect'

import {
  exec,
  handle,
  responseEnded,
  scriptedProvider,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { createThread, pollUntil, reply, resultOf, run, tagged } from './scenario.test-utils.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'

const hold = 'Hold the heavy tests. Phase 2 has priority on this machine.'

const notes = (request: ModelRequest) =>
  request.messages.flatMap((message) => (message._tag === 'RunNote' ? [message.text] : []))

const seen = (request: ModelRequest) => notes(request).filter((text) => text.includes(hold)).length

test('a requested run tells a thread that waits for a command, and the requester gets the real answer', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target: lead, project } = yield* projectPair
      const fs = yield* FileSystem.FileSystem
      const busy = yield* createThread(database, project)
      const idle = yield* createThread(database, project)
      const read = yield* Deferred.make<boolean>()
      const turns = new Map<ThreadId, number>()

      const script = `text((await tools.exec_command({cmd:"touch started; while [ ! -f go ]; do sleep 0.02; done; echo passed | tee finished",yield_time_ms:30000})).output)`

      const busyTurn = (request: ModelRequest, turn: number) => {
        if (turn === 1) {
          return Stream.make(exec('tests', script), responseEnded('ToolUse'))
        }

        if (turn === 2) {
          return Stream.fromEffect(
            fs.exists(join(project, 'finished')).pipe(
              Effect.orDie,
              Effect.flatMap((finished) =>
                Deferred.succeed(read, seen(request) === 1 && !finished),
              ),
            ),
          ).pipe(
            Stream.drain,
            Stream.concat(
              Stream.make(
                toolCall('wait', 'collect', { cell_id: handle(request.messages) }),
                responseEnded('ToolUse'),
              ),
            ),
          )
        }

        return reply('Tests passed.')()
      }

      const route = (request: ModelRequest) => {
        const turn = (turns.get(request.threadId) ?? 0) + 1

        turns.set(request.threadId, turn)

        if (request.threadId === busy) {
          return busyTurn(request, turn)
        }

        if (request.threadId === source && turn === 1) {
          return Stream.make(
            toolCall('message_thread', 'ask', { thread: lead, text: 'Tell every thread to hold.' }),
            responseEnded('ToolUse'),
          )
        }

        if (request.threadId === lead && turn === 1) {
          return Stream.make(
            toolCall('send_notice', 'notice', { threads: [busy, idle], text: hold }),
            responseEnded('ToolUse'),
          )
        }

        return reply(request.threadId === lead ? 'Both threads were told.' : 'Noted.')()
      }

      const provider = scriptedProvider(
        Array.from({ length: 16 }, () => route),
        [{ ...stubModel, contextWindow: 200_000 }],
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: busy, inputId: InputId.make('work'), text: 'Run the tests.' })

      yield* pollUntil(fs.exists(join(project, 'started')), (started) => started)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Hold tests.' })

      const answered = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'ThreadRequestClosed').length === 1,
      )

      const sent = provider.requests.findLast(({ threadId }) => threadId === lead)

      expect(sent && resultOf(sent, 'notice')).toMatchObject({ outcome: { _tag: 'Completed' } })

      expect(tagged(answered, 'ThreadRequestClosed')).toMatchObject([
        { status: 'completed', answer: 'Both threads were told.' },
      ])

      expect(yield* Deferred.await(read)).toBe(true)

      yield* fs.writeFileString(join(project, 'go'), '')

      yield* pollUntil(store.read(busy), (events) => tagged(events, 'RunEnded').length === 1)

      const last = provider.requests.findLast(({ threadId }) => threadId === busy)

      expect(last && resultOf(last, 'collect')).toMatchObject({
        outcome: { _tag: 'Completed', content: expect.stringContaining('passed') },
      })

      expect(last && seen(last)).toBe(1)
      expect(provider.requests.some(({ threadId }) => threadId === idle)).toBe(false)
    }),
  ))
