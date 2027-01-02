import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reply, run, tagged, threadProject } from './scenario.test-utils.ts'
import { completed, names, requestServer } from './thread-requests.fixture.ts'

const open = () => Stream.make(toolCall('open_team', 'open', {}), responseEnded('ToolUse'))

const task = {
  action: {
    _tag: 'Create',
    tasks: [{ title: 'Check imports', expected: 'Build passes', needs: [] }],
  },
}

const plan = () => Stream.make(toolCall('plan_board', 'plan', task), responseEnded('ToolUse'))
const read = () => Stream.make(toolCall('board'), responseEnded('ToolUse'))
const input = { inputId: InputId.make('original'), text: 'Plan it.' }

test('the live original run reads and updates its bound objective after a provider pause', () =>
  run(
    Effect.gen(function* () {
      const { id, database, directory } = yield* threadProject

      const provider = scriptedProvider(
        [
          open,
          () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Pause.' })),
          plan,
          read,
          reply('Recovered.'),
        ],
        [{ ...stubModel, contextWindow: 200_000 }],
      )

      const { execution, store } = yield* requestServer(
        database,
        directory,
        provider,
        undefined,
        undefined,
        undefined,
        { teamPlanning: true },
      )

      yield* execution.submit({ ...input, id })

      yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      const paused = yield* store.read(id)
      const { runId } = provider.requestAt(0)

      expect(paused.at(-1)).toMatchObject({ _tag: 'RunPaused', runId, reason: 'InvalidRequest' })

      yield* execution.follow({ id, after: paused.length, resume: true }).pipe(Stream.runDrain)

      const history = yield* store.read(id)

      expect(tagged(history, 'InputAccepted')).toMatchObject([{ runId, inputId: 'original' }])
      expect(history.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
      expect(provider.requestAt(2).runId).toBe(runId)
      expect(names(provider.requestAt(2))).toContain('plan_board')
      expect(names(provider.requestAt(3))).toContain('board')

      const last = provider.requestAt(4)
      const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
      const { objective } = receipt(completed(last, 'open'))

      expect(receipt(completed(last, 'plan'))).toMatchObject({ objective, revision: 2 })

      const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))

      expect(snapshot(completed(last, 'board'))).toMatchObject({
        objective,
        revision: 2,
        tasks: [{ title: 'Check imports' }],
      })
    }),
  ))
