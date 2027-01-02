import { expect, test } from 'bun:test'

import { InputId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'

import { turn } from './board-expansion.fixture.ts'
import { reply, run, tagged, threadProject } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { names, runsEnded } from './thread-requests.fixture.ts'

const parked = Effect.gen(function* () {
  const fixture = yield* threadProject
  const { id } = fixture

  const server = yield* planningServer(fixture, [
    turn('open_team', 'open', {}),
    turn('wait_board', 'listen', { until: 'Ready' }),
    reply('Private reply.'),
  ])

  yield* server.execution.submit({
    id,
    inputId: InputId.make('plan'),
    text: 'Wait for available work.',
  })

  yield* server.execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

  const history = yield* server.store.read(id)

  return { ...fixture, ...server, history }
})

test('an idle Board wait parks the call in its own run without a synthetic input or model poll', () =>
  run(
    Effect.gen(function* () {
      const { history, provider } = yield* parked

      expect(names(provider.requestAt(1))).toContain('wait_board')

      expect(tagged(history, 'ToolCallStarted')).toContainEqual(
        expect.objectContaining({ toolCallId: 'listen', boardWait: { until: 'Ready' } }),
      )

      expect(tagged(history, 'ToolCallFinished').map((event) => event.toolCallId)).toEqual([
        ToolCallId.make('open'),
      ])

      expect(tagged(history, 'InputQueued')).toHaveLength(1)
      expect(tagged(history, 'InputAccepted')).toHaveLength(1)
      expect(tagged(history, 'RunEnded')).toEqual([])
      expect(provider.requests).toHaveLength(2)
    }),
  ))

test('a ready signal immediately resumes the same run once and the agent must read then claim', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture

      const server = yield* planningServer(fixture, [
        turn('open_team', 'open', {}),
        turn('plan_board', 'add', {
          revision: 1,
          action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
        }),
        turn('wait_board', 'listen', { until: 'Ready' }),
        turn('board', 'read', {}),
        turn('work_board', 'claim', { revision: 2, action: { _tag: 'Claim' } }),
        reply('Done.'),
      ])

      yield* server.execution.submit({
        id,
        inputId: InputId.make('plan'),
        text: 'Start on available work.',
      })

      const events = yield* runsEnded(server, id, 1)

      expect(tagged(events, 'InputAccepted')).toHaveLength(1)

      const [run] = tagged(events, 'InputAccepted')

      expect(tagged(events, 'ToolCallFinished')).toMatchObject([
        { toolCallId: 'open' },
        { toolCallId: 'add' },
        {
          toolCallId: 'listen',
          runId: run?.runId,
          outcome: { _tag: 'Completed', content: expect.stringContaining('"until":"Ready"') },
        },
        {
          toolCallId: 'read',
          runId: run?.runId,
          outcome: { _tag: 'Completed', content: expect.stringContaining('"revision":2') },
        },
        {
          toolCallId: 'claim',
          runId: run?.runId,
          outcome: { _tag: 'Completed', content: expect.stringContaining('"revision":3') },
        },
      ])
    }),
  ))

test('a private DM ends an idle wait and reaches the model once in the run that waited', () =>
  run(
    Effect.gen(function* () {
      const server = yield* parked
      const { execution, id, provider } = server
      const inputId = InputId.make('private')

      yield* execution.submit({ id, inputId, text: 'Change of plan.' })

      const events = yield* runsEnded(server, id, 1)
      const { runId } = provider.requestAt(1)

      expect(tagged(events, 'RunCancelled')).toEqual([])

      expect(tagged(events, 'InputAccepted')).toMatchObject([
        { inputId: 'plan', runId },
        { inputId, runId },
      ])

      expect(tagged(events, 'ToolCallFinished').at(-1)).toMatchObject({
        toolCallId: 'listen',
        runId,
        outcome: {
          _tag: 'Completed',
          content:
            '{"interrupted":"The user sent a message, so this wait ended without a signal."}',
        },
      })

      expect(provider.requests).toHaveLength(3)
      expect(provider.requestAt(2).runId).toBe(runId)
      expect(names(provider.requestAt(2))).toContain('work_board')

      expect(
        provider
          .requestAt(2)
          .messages.flatMap((entry) => (entry._tag === 'UserMessage' ? [entry.text] : [])),
      ).toEqual(['Wait for available work.', 'Change of plan.'])
    }),
  ))
