import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { VisibleMemory } from '@harness/agent-loop/context-memory'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import {
  answer,
  runWithLoop,
  scriptedProvider,
  stop,
  stubModel,
  thread,
} from '../../agent-loop/src/agent-loop.fixture.ts'
import { requestMemory } from '../../agent-loop/src/request-memory.ts'
import { assistant, definition, request, toolResponse, user } from './provider-claude.fixture.ts'
import { acknowledge, planRequest } from './session-plan.ts'

test('continues an equal rebuilt prefix only while its content matches', () => {
  const session = acknowledge(request([user('first')]), 'launch', [], new Set())
  const rebuilt = { text: 'first', _tag: 'UserMessage' as const, mentions: [], attachments: [] }
  const followUp = request([rebuilt, user('next')])

  expect(planRequest(session, followUp, 'launch')).toMatchObject({
    _tag: 'Continue',
    input: { _tag: 'User', messages: [{ _tag: 'UserMessage', text: 'next' }] },
  })

  rebuilt.text = 'edited'

  expect(planRequest(session, followUp, 'launch')).toEqual({ _tag: 'Fresh' })
})

test('continues with an evidence note next to a user message and replays after a saved preference changes', () => {
  const first = { _tag: 'RunNote', text: 'Use Portuguese', memory: true } as const
  const history = [first, user('hello')]
  const session = acknowledge(request(history), 'launch', [], new Set())
  const note = { ...first, text: 'Earlier decision' }

  expect(
    planRequest(session, request([...history, note, user('continue')]), 'launch'),
  ).toMatchObject({
    _tag: 'Continue',
    input: { _tag: 'User', messages: [user('RUN NOTE: Earlier decision'), user('continue')] },
  })

  expect(
    planRequest(
      session,
      request([{ ...first, text: 'Use Italian' }, user('hello'), user('continue')]),
      'launch',
    ),
  ).toEqual({ _tag: 'Fresh' })
})

test('continues the live process with a run note alone', () => {
  const history = [user('hello')]
  const session = acknowledge(request(history), 'launch', [], new Set())
  const note = { _tag: 'RunNote', text: 'Background work finished.' } as const

  expect(planRequest(session, request([...history, note]), 'launch')).toMatchObject({
    _tag: 'Continue',
    input: { _tag: 'User', messages: [user('RUN NOTE: Background work finished.')] },
  })

  expect(planRequest(session, request(history), 'launch')).toEqual({ _tag: 'Fresh' })
})

test('rebuilds instead of sending a result to a warm decide call with unredacted arguments', () => {
  const tools = [{ ...definition, name: 'decide' }]
  const first = request([user('Record the material choice.')], { tools })
  const call = { ...toolResponse(0), name: 'decide', arguments: { choice: 'Use cork tiles.' } }
  const session = acknowledge(first, 'launch', [call], new Set([call.toolCallId]))

  const result = {
    _tag: 'ToolResult',
    toolCallId: call.toolCallId,
    outcome: { _tag: 'Completed', content: 'Proposal created.' },
  } as const

  const original = request([...first.messages, assistant(first, [call]), result], { tools })

  const redacted = request(
    [...first.messages, assistant(first, [{ ...call, arguments: {} }]), result],
    { tools },
  )

  expect(planRequest(session, original, 'launch')).toEqual({
    _tag: 'Continue',
    input: { _tag: 'ToolResults', results: [result] },
  })

  expect(planRequest(session, redacted, 'launch')).toEqual({ _tag: 'Fresh' })
})

const workerRequest = (
  history: ModelRequest['messages'],
  text: string | undefined,
  scope = 'consent-1',
) => {
  const records =
    text === undefined ? [] : [{ number: 4, line: JSON.stringify({ topic: 'D4', text }) }]

  const note = records.map(({ line }) => ({ _tag: 'RunNote', text: line, memory: true }) as const)

  return request([...note, ...history], { workerDecisions: { scope, records } })
}

test('updates one decision in place and can retire the last one without losing the scope', () => {
  const first = user('Check the finish.')
  const ready = acknowledge(workerRequest([first], 'Use wax.'), 'launch', [], new Set())
  const second = user('Check materials.')
  const updated = workerRequest([first, second], 'Use oil.')

  expect(planRequest(ready, updated, 'launch')).toMatchObject({
    _tag: 'Continue',
    input: {
      _tag: 'User',
      messages: [user(expect.stringMatching(/\n\{"topic":"D4","text":"Use oil\."\}$/u)), second],
    },
  })

  const current = acknowledge(updated, 'launch', [], new Set())
  const third = user('Continue.')
  const empty = workerRequest([first, second, third], undefined)

  expect(planRequest(current, empty, 'launch')).toMatchObject({
    _tag: 'Continue',
    input: {
      _tag: 'User',
      messages: [user(expect.stringContaining('Retired project decisions: D4.')), third],
    },
  })

  expect(planRequest(current, workerRequest([first, second], undefined), 'launch')).toEqual({
    _tag: 'Fresh',
  })

  const cleared = acknowledge(empty, 'launch', [], new Set())
  const fourth = user('Check the new convention.')

  expect(
    planRequest(cleared, workerRequest([first, second, third, fourth], 'Use varnish.'), 'launch'),
  ).toMatchObject({
    _tag: 'Continue',
    input: {
      _tag: 'User',
      messages: [user(expect.stringContaining('"text":"Use varnish."')), fourth],
    },
  })
})

test('does not continue a worker session across consent scopes', () => {
  const first = user('Check the finish.')
  const ready = acknowledge(workerRequest([first], 'Use wax.'), 'launch', [], new Set())
  const history = [first, user('Continue.')]

  expect(planRequest(ready, workerRequest(history, 'Use wax.', 'consent-2'), 'launch')).toEqual({
    _tag: 'Fresh',
  })
})

const truncatedRequest = (history: ModelRequest['messages'], workerScope: string) => {
  const visible: VisibleMemory = {
    history: 'Private',
    workerScope,
    entries: Array.from({ length: 8 }, (_, index) => ({
      id: `decision-${index + 1}`,
      topic: `D${index + 1}`,
      text: 'd'.repeat(960),
      kind: 'Decision',
      scope: 'project',
      available: true,
      source: null,
      updatedAt: 0,
    })),
  }

  const model = { ...stubModel, provider: 'Claude' as const, contextWindow: 100_000 }

  return requestMemory(thread, Option.some(model), () => Effect.succeed(visible), true).pipe(
    Effect.flatMap((memory) => memory.refresh(history)),
    Effect.map(({ context }) => request(context.messages, context)),
    Effect.runSync,
  )
}

test('continues a session with truncated decisions only under the same consent scope', () => {
  const first = user('Check the finish.')
  const ready = acknowledge(truncatedRequest([first], 'consent-1'), 'launch', [], new Set())
  const next = user('Continue.')

  expect(planRequest(ready, truncatedRequest([first, next], 'consent-1'), 'launch')).toMatchObject({
    _tag: 'Continue',
    input: { _tag: 'User', messages: [next] },
  })

  expect(planRequest(ready, truncatedRequest([first, next], 'consent-2'), 'launch')).toEqual({
    _tag: 'Fresh',
  })
})

test('rebuilds for a decision change while a tool result is pending', () => {
  const first = user('Check the finish.')
  const initial = workerRequest([first], 'Use wax.')
  const call = toolResponse(0)
  const awaiting = acknowledge(initial, 'launch', [call], new Set([call.toolCallId]))

  const result = {
    _tag: 'ToolResult',
    toolCallId: call.toolCallId,
    outcome: { _tag: 'Completed', content: 'Checked.' },
  } as const

  const history = [first, assistant(initial, [call]), result]

  expect(planRequest(awaiting, workerRequest(history, 'Use wax.'), 'launch')).toEqual({
    _tag: 'Continue',
    input: { _tag: 'ToolResults', results: [result] },
  })

  expect(planRequest(awaiting, workerRequest(history, 'Use oil.'), 'launch')).toEqual({
    _tag: 'Fresh',
  })
})

test.each([
  {
    text: '@Orders',
    mentions: [{ start: 0, end: 7, target: { _tag: 'Thread', thread: ThreadId.make('source') } }],
  },
  { text: '@Team', mentions: [{ start: 0, end: 5, target: { _tag: 'Group', group: 'team' } }] },
  { text: '[[thread:source]]', mentions: [] },
  { text: '[[group:team]]', mentions: [] },
] as const)(
  'continues the provider session after a run referencing $text',
  async ({ text, mentions }) => {
    const provider = scriptedProvider([answer('Done'), stop])

    await runWithLoop(
      provider.layer,
      [],
      Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.submit(thread, text, 'Interrupt', undefined, [], undefined, undefined, mentions)

        yield* loop.run(thread)

        yield* loop.submit(thread, 'Next', 'Interrupt')

        yield* loop.run(thread)
      }),
    )

    const session = acknowledge(
      provider.requestAt(0),
      'launch',
      [{ _tag: 'AssistantText', text: 'Done' }],
      new Set(),
    )

    expect(planRequest(session, provider.requestAt(1), 'launch')).toMatchObject({
      _tag: 'Continue',
      input: { _tag: 'User', messages: [{ text: 'Next' }] },
    })
  },
)
