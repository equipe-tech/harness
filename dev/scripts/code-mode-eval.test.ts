import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Option } from 'effect'

import {
  CellId,
  ResponseId,
  RunId,
  ThreadId,
  ToolCallId,
} from '../../packages/contracts/src/ids.ts'
import type { ThreadEvent } from '../../packages/contracts/src/thread-event.ts'
import { eventMetrics } from './code-mode-events.ts'
import { readTrial } from './code-mode-recording.ts'
import { adapterBytes } from './code-mode-wire.ts'

const threadId = ThreadId.make('trial')
const runId = RunId.make('run')
const responseId = ResponseId.make('response')

test('counts free-form exec calls and their results through the Codex adapter', () => {
  const toolCallId = ToolCallId.make('cell')

  const metrics = adapterBytes([
    {
      threadId,
      runId,
      responseId,
      account: Option.none(),
      model: 'stub',
      thinking: 'off',
      speed: 'standard',
      systemPrompt: 'Calculate.',
      tools: [{ name: 'exec', description: 'Run JavaScript.', inputSchema: { type: 'object' } }],
      messages: [
        { _tag: 'UserMessage', text: 'What is six times seven?', attachments: [], mentions: [] },
        {
          _tag: 'ModelResponse',
          responseId,
          items: [{ _tag: 'ToolCall', name: 'exec', toolCallId, arguments: { code: '6*7' } }],
        },
        { _tag: 'ToolResult', toolCallId, outcome: { _tag: 'Completed', content: '42' } },
      ],
    },
  ])

  expect(metrics.codexRequestBytes).toBe(662)
})

test('counts repeated results at 8192 UTF-8 bytes of JSON but not just below', () => {
  const cellId = CellId.make('cell')

  const events = [0, 1, 2].flatMap((i): ReadonlyArray<ThreadEvent> => {
    const toolCallId = ToolCallId.make('read' + i)
    const nested = { cellId, line: 1 }
    const prefix = { runId, toolCallId, recordedAt: 0 }
    const content = 'é'.repeat(4094) + (i === 2 ? 'x' : 'xx')

    return [
      {
        ...prefix,
        sequence: i * 2 + 1,
        _tag: 'ToolCallStarted',
        nested: { ...nested, name: 'read', arguments: { path: 'orders.json' } },
      },
      {
        ...prefix,
        sequence: i * 2 + 2,
        _tag: 'ToolCallFinished',
        nested,
        outcome: { _tag: 'Completed', content },
      },
    ]
  })

  expect(eventMetrics(events).costlyRepeats).toBe(1)
})

test('counts standalone discovery cells but not mixed responses as lookup rounds', () => {
  const events: Array<ThreadEvent> = []
  const prefix = { runId, recordedAt: 0 }

  const respond = (id: string, codes: ReadonlyArray<string>) => {
    const responseId = ResponseId.make(id)

    for (const code of codes) {
      const sequence = events.length + 1
      const toolCallId = ToolCallId.make(String(sequence))

      events.push(
        {
          ...prefix,
          sequence,
          _tag: 'ItemCompleted',
          responseId,
          item: { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: { code } },
        },
        {
          ...prefix,
          sequence: sequence + 1,
          _tag: 'CellStarted',
          cellId: CellId.make(`cell-${toolCallId}`),
          toolCallId,
        },
        {
          ...prefix,
          sequence: sequence + 2,
          _tag: 'ToolCallFinished',
          toolCallId,
          outcome: { _tag: 'Completed', content: 'é' },
        },
      )
    }

    events.push({
      ...prefix,
      sequence: events.length + 1,
      _tag: 'ResponseEnded',
      responseId,
      model: 'stub',
      promptCharacters: 20,
      usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 7 },
    })
  }

  respond('lookup', ["api('exec_command').trim()", 'text(api());'])

  respond('ranked', [
    `text(api({query:'file, name',limit:2,namespace:"work"}));`,
    'api({namespace:"forge"})',
  ])

  respond('not lookup', ['api({query:"x"}); await tools.read({})', 'api({query:tools.query()})'])

  respond('mixed', ['api("read")', 'text("api()")', 'api(); await tools.files({})'])

  expect(eventMetrics(events)).toMatchObject({
    discoveryCells: 5,
    discoveryOnlyResponses: 2,
    discoveryBytes: 20,
  })
})

test('measures a fresh text trial to its terminal event and refuses assisted or resumed runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'code-mode-trial-'))

  try {
    const filename = join(dir, 'trial.sqlite')
    using db = new Database(filename)

    db.run(
      'CREATE TABLE thread_events(thread_id TEXT, sequence INTEGER, recorded_at INTEGER, payload TEXT)',
    )

    const insert = db.query('INSERT INTO thread_events VALUES(?,?,?,?)')
    const inputId = 'input'

    for (const id of ['trial', 'assisted', 'resumed', 'background', 'another-run']) {
      const events = [
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Calculate.',
          attachments: [],
          mentions: [],
          delivery: 'Interrupt',
          ...(id === 'resumed' && { continuation: true }),
          ...(id === 'background' && { background: true }),
        },
        { _tag: 'InputAccepted', runId, inputId },
        ...(id === 'assisted'
          ? [{ _tag: 'QuestionAnswered', runId, toolCallId: 'ask', inputId: 'reply', text: 'yes' }]
          : []),
        {
          _tag: 'ResponseEnded',
          runId,
          responseId,
          model: 'stub',
          usage: { input: 7, cacheRead: 2, cacheWrite: 1, output: 4 },
          promptCharacters: 20,
        },
        { _tag: 'RunEnded', runId },
        { _tag: 'CommandSessionClosed', runId, sessionId: 17, reason: 'Exited' },
        ...(id === 'another-run' ? [{ _tag: 'RunCancelled', runId: 'another' }] : []),
      ]

      events.forEach((event, index) =>
        insert.run(id, index + 1, 100 + index * 10, JSON.stringify(event)),
      )
    }

    expect(readTrial(filename, threadId)).toMatchObject({
      inputTokens: 10,
      outputTokens: 4,
      requests: 1,
      elapsedMs: 30,
      status: 'Ended',
    })

    for (const id of ['assisted', 'resumed', 'background', 'another-run']) {
      expect(() => readTrial(filename, ThreadId.make(id))).toThrow('Expected')
    }
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})
