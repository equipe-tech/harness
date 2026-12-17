import { expect, test } from 'bun:test'

import { ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { decodeLine } from './cli-protocol.ts'
import { reduceEvent, startResponse } from './response-reducer.ts'

const transitions = (lines: ReadonlyArray<string>) => {
  let state = startResponse(0n)

  return lines.map((line, index) => {
    const message = Effect.runSync(decodeLine(line, BigInt(index) * 1_000_000n))

    if (message.type !== 'stream_event') {
      throw new Error('Expected stream event')
    }

    const transition = reduceEvent(state, message.event)

    state = transition.state

    return transition
  })
}

const run = (lines: ReadonlyArray<string>) =>
  transitions(lines).flatMap(({ event }) => (event ? [event] : []))

test.each([
  ['max_tokens', { _tag: 'OutputLimit' }],
  ['stop_sequence', { _tag: 'StopSequence' }],
  ['pause_turn', { _tag: 'Unfinished' }],
  ['refusal', { _tag: 'Refusal' }],
  ['future_stop_2', { _tag: 'Unknown', reason: 'future_stop_2' }],
  ['private detail: user@example.org', { _tag: 'Unknown' }],
  ['x'.repeat(65), { _tag: 'Unknown' }],
] as const)('keeps the outcome for %s across a usage-only delta', (stop_reason, outcome) => {
  const events = run([
    JSON.stringify({
      type: 'stream_event',
      event: { type: 'message_delta', delta: { stop_reason } },
    }),
    '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":null},"usage":{"output_tokens":5}}}',
    '{"type":"stream_event","event":{"type":"message_stop"}}',
  ])

  expect(events).toEqual([
    {
      _tag: 'ResponseEnded',
      outcome,
      usage: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 },
    },
  ])
})

test('rejects truncated arguments on tool block close without emitting a call', () => {
  const closed = transitions([
    '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_truncated","name":"sample","input":{}}}}',
    String.raw`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"partial_json":"{\"n\":"}}}`,
    '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  ]).at(-1)

  expect(closed?.invalid).toBe(true)
  expect(closed?.event).toBeUndefined()
})

test('reconstructs fragmented tool arguments by block index and merges sampling usage', () => {
  expect(
    run([
      '{"type":"stream_event","extra":true,"event":{"type":"message_start","message":{"usage":{"input_tokens":11,"cache_read_input_tokens":12,"cache_creation_input_tokens":13,"cache_creation":{"ephemeral_5m_input_tokens":4,"ephemeral_1h_input_tokens":9}}}}}',
      '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_first","name":"first"}}}',
      '{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_second","name":"second"}}}',
      String.raw`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"partial_json":"{\"n\":"}}}`,
      String.raw`{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"partial_json":"{\"n\":2}"}}}`,
      '{"type":"stream_event","event":{"type":"content_block_stop","index":1}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"partial_json":"1}"}}}',
      '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
      '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":null,"output_tokens":14}}}',
      '{"type":"stream_event","event":{"type":"message_stop"}}',
    ]),
  ).toEqual([
    {
      _tag: 'ItemClosed',
      item: {
        _tag: 'ToolCall',
        toolCallId: ToolCallId.make('toolu_second'),
        name: 'second',
        arguments: { n: 2 },
      },
      itemIndex: 1,
    },
    {
      _tag: 'ItemClosed',
      item: {
        _tag: 'ToolCall',
        toolCallId: ToolCallId.make('toolu_first'),
        name: 'first',
        arguments: { n: 1 },
      },
      itemIndex: 0,
    },
    {
      _tag: 'ResponseEnded',
      outcome: { _tag: 'ToolUse' },
      timing: { timeToFirstTokenMs: 3, generationMs: 6 },
      usage: { input: 11, output: 14, cacheRead: 12, cacheWrite: 13, cacheWriteOneHour: 9 },
    },
  ])
})
