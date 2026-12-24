import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { imageAttachment } from './attachment.fixture.ts'
import { generatedTurns, seededRandom } from './generated-history.fixture.ts'
import { contextLength, estimateContext, planCompaction } from './history-compaction.ts'
import { appendHistory, followHistory } from './history-lineage.ts'
import { hasRequestImages } from './model-provider.ts'
import { projectRequestInput, withheldThrough } from './request-attachments.ts'
import { sequenced } from './thread-events.test-utils.ts'
import {
  contextMessages,
  modelContext,
  pendingInput,
  withAcceptedInput,
  withMemoryNotes,
} from './thread-projections.ts'
import type { ToolDefinition } from './tool-registry.ts'

type History = ReadonlyArray<ThreadEvent>

type Settings = {
  readonly model: Parameters<typeof planCompaction>[0]['model']
  readonly systemPrompt: string
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly hasRecall: boolean
  readonly memoryCharacters: number
}

const textModel = { id: 'text', imageInput: false, contextWindow: 3000 } as const

const imageModel = {
  id: 'image',
  imageInput: true,
  imageRequestByteLimit: 140,
  contextWindow: 9000,
} as const

const tool = { name: 'exec', description: 'Run code', inputSchema: { type: 'object' } }

const notes = new Map([
  [0, 'Prefer metric units'],
  [5, 'Use Bun'],
])

const requestAt = (events: History, runId: RunId, settings: Settings) => {
  const context = modelContext(events)
  const input = { ...settings, events, runId, fileOperations: () => [] }
  const sent = projectRequestInput(context, settings.model, withheldThrough(events), runId)
  const messages = contextMessages(sent)

  return {
    estimate: estimateContext(input, context),
    length: contextLength(context, settings.hasRecall),
    messages,
    noted: withMemoryNotes(messages, notes),
    images: hasRequestImages(messages),
    trigger: planCompaction({ ...input, reason: 'Trigger', adaptiveCompaction: true }, context),
    overflow: planCompaction({ ...input, reason: 'Overflow' }, context),
  }
}

const replay = (seed: number) => {
  const random = seededRandom(seed)
  const turns = generatedTurns(random)

  const requests: Array<{ readonly events: History; readonly runId: RunId; settings: Settings }> =
    []

  const outcomes: Array<ReturnType<typeof requestAt>> = []
  let history: History = []

  followHistory(undefined, history)

  const numbered = (data: ReadonlyArray<ThreadEventData>) => {
    const last = history.at(-1)?.sequence ?? 0

    return data.map((event, index) => ({ ...event, sequence: last + index + 1, recordedAt: seed }))
  }

  const append = (data: ReadonlyArray<ThreadEventData>) => {
    const events = numbered(data)
    const middle = random.below(events.length + 1)

    history = appendHistory(appendHistory(history, events.slice(0, middle)), events.slice(middle))
  }

  const request = (events: History, runId: RunId) => {
    const settings: Settings = {
      model: random.chance(0.8) ? textModel : imageModel,
      systemPrompt: random.chance(0.9) ? 'prompt' : 'another prompt',
      tools: random.chance(0.9) ? [tool] : [],
      hasRecall: random.chance(0.5),
      memoryCharacters: random.below(3) * 50,
    }

    const outcome = requestAt(events, runId, settings)

    requests.push({ events, runId, settings })

    outcomes.push(outcome)

    return { outcome, model: settings.model.id }
  }

  const compact = ({ overflow }: ReturnType<typeof requestAt>, likelihood: number) => {
    if (Option.isSome(overflow) && random.chance(likelihood)) {
      append([overflow.value])
    }
  }

  const rewrite = () => {
    if (random.chance(0.4)) {
      history = requests[random.below(requests.length)]?.events ?? history

      return
    }

    const index = random.below(history.length)
    const event = history[index]

    if (event && random.chance(0.1)) {
      history = appendHistory(history, [event])
    } else if (random.chance(0.3)) {
      history = history.slice(0, index + 1)
    } else if (event?._tag === 'InputQueued') {
      history = history.with(index, { ...event, text: 'edited' })
    } else {
      history = history.toSpliced(index, 1)
    }

    followHistory(undefined, history)
  }

  const run = (index: number) => {
    const inputId = InputId.make(`input-${index}`)
    const runId = RunId.make(`run-${random.chance(0.1) ? 0 : index}`)
    const answers = 1 + random.below(4)

    append(turns.input(inputId))

    let { model } = request(withAcceptedInput(history, pendingInput(history), runId), runId)

    append([{ _tag: 'InputAccepted', inputId, runId }])

    for (let answer = 1; answer <= answers; answer += 1) {
      append(turns.response(runId, model, answer === answers))

      append(random.chance(0.12) ? turns.late(runId) : [])

      append(random.chance(0.05) ? [{ _tag: 'AttachmentsWithheld', runId, through: 9 }] : [])

      const next = request(history, runId)

      model = next.model

      compact(next.outcome, 0.08)
    }

    append(turns.ending(runId))
  }

  for (let index = 0; index < 24; index += 1) {
    run(index)

    if (random.chance(0.05)) {
      rewrite()
    }
  }

  return { requests, outcomes }
}

const seeds = Array.from({ length: 24 }, (_, index) => index + 1)

test.each(seeds)('history %i yields the same requests with and without earlier work', (seed) => {
  const { requests, outcomes } = replay(seed)

  const separate = requests.map(({ events, runId, settings }) =>
    requestAt(structuredClone(events), runId, settings),
  )

  expect(outcomes).toStrictEqual(separate)
})

const runId = RunId.make('run')
const inputId = InputId.make('input')
const cellId = CellId.make('cell')
const toolCallId = ToolCallId.make('exec')

const said = (id: string, text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make(id),
  item: { _tag: 'AssistantText', text },
})

const reply = (id: string, text: string): ReadonlyArray<ThreadEventData> => [
  said(id, text),
  {
    _tag: 'ResponseEnded',
    runId,
    responseId: ResponseId.make(id),
    model: 'stub',
    usage: { input: 700, output: 40, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 8,
  },
]

const estimate = (events: History, context = modelContext(events)) =>
  estimateContext(
    { events, model: { ...imageModel, id: 'stub' }, systemPrompt: 'prompt', tools: [] },
    context,
  )

const asked: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    inputId,
    text: 'Look',
    delivery: 'Interrupt',
    attachments: [imageAttachment],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId, runId },
]

const call: ThreadEventData = {
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('call'),
  item: { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: { code: 'text(1)' } },
}

const returned: ThreadEventData = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'done '.repeat(200) },
}

const releasedCall: ReadonlyArray<ThreadEventData> = [
  ...asked,
  call,
  returned,
  said('kept', 'Kept'),
  {
    _tag: 'HistoryCompacted',
    runId,
    reason: 'Trigger',
    firstKept: 5,
    summary: 'summary',
    excerpts: [],
    dropped: 0,
  },
]

test.each([
  [
    'a late item of an abandoned response',
    asked,
    [said('partial', 'Start'), ...reply('last', 'Done'), said('partial', 'late '.repeat(200))],
  ],
  ['a late result of an abandoned call', asked, [call, ...reply('last', 'Done'), returned]],
  [
    'images withheld after the measured request',
    asked,
    [...reply('last', 'Done'), { _tag: 'AttachmentsWithheld', runId, through: 2 }],
  ],
  [
    'a released call that a lost cell still held',
    releasedCall,
    [
      { _tag: 'CellStarted', runId, cellId, toolCallId },
      ...reply('last', 'Done'),
      { _tag: 'CellOutputLost', runId, cellId, status: 'Completed' },
    ],
  ],
  [
    'the end of a session that a cancelled run left open',
    [
      ...asked,
      { _tag: 'CommandSessionOpened', runId, sessionId: 3 },
      { _tag: 'RunCancelled', runId },
      said('next', 'Next'),
    ],
    [{ _tag: 'CommandSessionClosed', runId, sessionId: 3, reason: 'Exited' }],
  ],
] as const)('an estimate stays exact after %s', (_, before, after) => {
  const events = sequenced([...before, ...after])
  const earlier = events.slice(0, before.length)

  followHistory(undefined, earlier)

  modelContext(earlier)

  expect(estimate(appendHistory(earlier, events.slice(before.length)))).toEqual(
    estimate(structuredClone(events)),
  )
})

test('a context of another branch does not stand in for the measured request', () => {
  const root = sequenced(reply('first', 'Shared'))

  followHistory(undefined, root)

  modelContext(root)

  const branch = (middle: string) =>
    appendHistory(
      root,
      sequenced([
        ...reply('first', 'Shared'),
        ...reply('middle', middle),
        ...reply('last', 'Done'),
      ]).slice(2),
    )

  const short = branch('Short')
  const long = branch('Long '.repeat(400))

  const mixed = estimate(short, modelContext(long)).tokens

  expect(mixed).toBeGreaterThan(740)
  expect(estimate(short).tokens).toBe(740)
})

test('a sparse compacted history keeps the held input and earlier responses as it grows', () => {
  const initial = sequenced([...asked, said('retained', 'Retained')])

  followHistory(undefined, initial)

  const compacted = appendHistory(initial, [
    {
      _tag: 'HistoryCompacted',
      runId,
      sequence: 7,
      recordedAt: null,
      reason: 'Trigger',
      firstKept: 3,
      summary: 'Saved summary',
      omitRecallGuidance: true,
      dropped: 0,
      excerpts: [],
    },
  ])

  const saved = modelContext(compacted)

  const answerAt = (sequence: number): ThreadEvent => ({
    ...said('answer-' + sequence, 'Result ' + sequence),
    sequence,
    recordedAt: null,
  })

  const first = appendHistory(compacted, [answerAt(8)])
  const before = modelContext(first)

  const window = appendHistory(
    first,
    Array.from({ length: 31 }, (_, index) => answerAt(9 + index)),
  )

  modelContext(window)

  const after = modelContext(appendHistory(window, [answerAt(40)]))

  expect(after.omitRecallGuidance).toBe(true)
  expect(after.tail[0]).toBe(saved.tail[0])
  expect(after.tail[1]).toBe(before.tail[1])

  expect(contextMessages(after).slice(0, 4)).toMatchObject([
    { text: 'Saved summary' },
    { text: 'Look' },
    { items: [{ text: 'Retained' }] },
    { items: [{ text: 'Result 8' }] },
  ])

  expect(contextMessages(after).at(-1)).toMatchObject({ items: [{ text: 'Result 40' }] })

  expect(contextMessages(modelContext(initial))).toMatchObject([
    { text: 'Look' },
    { items: [{ text: 'Retained' }] },
  ])
})
