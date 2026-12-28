import { expect, test } from 'bun:test'

import {
  CellId,
  InputId,
  NoticeId,
  ResponseId,
  RunId,
  ThreadId,
  ToolCallId,
} from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { stubModel } from './agent-loop.fixture.ts'
import { planCompaction } from './history-compaction.ts'
import { compileSummary } from './history-summary.ts'
import { sequenced } from './thread-events.test-utils.ts'

const runId = RunId.make('run')
const source = ThreadId.make('8f2eb93f-2d1f-455d-97a2-90b8cad8bbae')
const empty: Parameters<typeof compileSummary>[0]['stored'] = { excerpts: [], dropped: 0 }

const read = (index: number, text: string): ThreadEventData => ({
  _tag: 'ThreadNoticeRead',
  runId,
  notice: NoticeId.make(`notice-${index}`),
  source,
  text,
  sentAt: Date.UTC(2026, 11, 28, 9, 30),
})

const request = (index: number): ThreadEventData => ({
  _tag: 'ThreadRequested',
  runId,
  toolCallId: ToolCallId.make(`send-${index}`),
  target: source,
  request: InputId.make(`request-${index}`),
  text: 'Check.',
  notify: true,
})

const input = (key: string, text: string): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make(key)

  return [
    { _tag: 'InputQueued', inputId, text, delivery: 'Interrupt', attachments: [], mentions: [] },
    { _tag: 'InputAccepted', inputId, runId },
  ]
}

const recallTopic = (run: string, topic: string): ReadonlyArray<ThreadEventData> => {
  const call = { runId: RunId.make(run), toolCallId: ToolCallId.make('lookup') }
  const nested = { cellId: CellId.make(run), line: 1 }

  return [
    {
      _tag: 'ToolCallStarted',
      ...call,
      nested: { ...nested, name: 'recall', arguments: { topic } },
    },
    {
      _tag: 'ToolCallFinished',
      ...call,
      nested,
      outcome: { _tag: 'Completed', content: 'Found.' },
    },
  ]
}

const answer = (index: number, text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make(`response-${index}`),
  item: { _tag: 'AssistantText', text },
})

const compile = (events: ReadonlyArray<ThreadEventData>, budget = 16_000, stored = empty) =>
  compileSummary({
    stored,
    budget,
    fileOperations: () => [],
    events: sequenced(events),
    from: 1,
    until: events.length + 1,
  })

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

const each = <A>(length: number, make: (index: number) => A) =>
  Array.from({ length }, (_, index) => make(index))

test('notices and other run notes have separate limits, and both keep their newest', () => {
  const before = [...each(8, request), ...each(32, (index) => read(index, `Hold ${index}.`))]
  const after = [...each(32, (index) => read(index, `Hold ${index}.`)), ...each(8, request)]

  for (const events of [before, after]) {
    const { summary, excerpts, dropped } = compile(events)
    const notices = excerpts.filter(({ notice }) => notice).map(({ text }) => text)

    expect(notices).toHaveLength(16)
    expect(notices[0]).toEndWith(': "Hold 16."')
    expect(notices[15]).toEndWith(': "Hold 31."')
    expect(dropped).toBe(16)
    expect(count(summary, /Recorded request "request-/gu)).toBe(8)
    expect(count(summary, /: "Hold \d+\."/gu)).toBe(16)
  }
})

test('the limit of 16 notices also holds when the next compaction adds more', () => {
  const first = compile(each(12, (index) => read(index, `First ${index}.`)))

  const second = compile(
    each(12, (index) => read(index, `Second ${index}.`)),
    16_000,
    first,
  )

  expect(count(second.summary, /: "First \d+\."/gu)).toBe(4)
  expect(count(second.summary, /: "Second \d+\."/gu)).toBe(12)
  expect(second.summary).not.toContain('"First 7."')
})

test('notices that do not fit in half of the budget leave from the oldest, without a gap', () => {
  const events = each(16, (index) => read(index, index % 2 ? `Short ${index}.` : 'x'.repeat(2000)))
  const { summary, excerpts } = compile(events, 6000)
  const shown = Array.from(summary.matchAll(/^- \[(\d+)\] Notice/gmu), (match) => Number(match[1]))

  expect(excerpts).toHaveLength(16)
  expect(shown.length).toBeGreaterThan(5)
  expect(shown.length).toBeLessThan(16)
  expect(shown).toEqual(each(shown.length, (index) => 17 - shown.length + index))

  const section = summary.slice(summary.indexOf('## Notices'), summary.indexOf('Recorded excerpts'))

  expect(JSON.stringify(section).length).toBeLessThanOrEqual(3000)
})

test('a long first request keeps its place at a small budget, and the footer counts the rest', () => {
  const first = 'Ship it. '.padEnd(880, 'x')

  const { summary, dropped } = compile(
    [...input('first', first), ...each(20, (index) => read(index, `Hold ${index}.`))],
    2200,
  )

  const shown = count(summary, /: "Hold \d+\."/gu)

  expect(summary).toContain(first)
  expect(shown).toBeGreaterThan(1)
  expect(shown).toBeLessThan(16)
  expect(dropped).toBe(4)
  expect(summary).toEndWith(`Recorded excerpts not shown: ${20 - shown}.`)
  expect(JSON.stringify(summary).length - 2).toBeLessThanOrEqual(2200)
})

test.each([3000, 3500])(
  'notices leave room for the first request and a request recalled by topic in %d characters',
  (budget) => {
    const first = 'Ship it. '.padEnd(880, 'x')
    const pinned = 'Orchid needs 42 boxes. '.padEnd(700, 'y')

    const { summary } = compile(
      [
        ...input('first', first),
        ...input('orchid', pinned),
        ...recallTopic('one', 'orchid'),
        ...recallTopic('two', 'orchid'),
        ...each(16, (index) => read(index, 'z'.repeat(2000))),
      ],
      budget,
    )

    expect(summary).toContain(first)
    expect(summary).toContain(pinned)
    expect(count(summary, /^- \[\d+\] Notice from thread/gmu)).toBeGreaterThan(0)
    expect(JSON.stringify(summary).length - 2).toBeLessThanOrEqual(budget)
  },
)

test.each(['x', '"', '\u0085', '漢'])(
  'the smallest supported window keeps 16 of 32 full notices of %j beside other work',
  (character) => {
    const longest = Math.floor(2000 / (JSON.stringify(character).length - 2))

    const events = sequenced([
      ...input('input', 'Ship the change.'),
      ...each(32, (index) => read(index, character.repeat(longest))),
      ...each(40, (index) => answer(index, `Step ${index}. ${'Work goes on. '.repeat(1300)}`)),
    ])

    const compaction = Option.getOrThrow(
      planCompaction({
        events,
        runId,
        model: { ...stubModel, contextWindow: 200_000 },
        systemPrompt: '',
        tools: [],
        fileOperations: () => [],
        reason: 'Trigger',
      }),
    )

    expect(count(compaction.summary, /^- \[\d+\] Notice from thread/gmu)).toBe(16)
    expect(compaction.summary).toContain('Ship the change.')
    expect(count(compaction.summary, /Step \d+\./gu)).toBeGreaterThan(5)
    expect(JSON.stringify(compaction.summary).length - 2).toBeLessThanOrEqual(16_000)
  },
)
