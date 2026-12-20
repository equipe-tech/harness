import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Option, Result } from 'effect'

import { imageAttachment } from './attachment.fixture.ts'
import { estimateContext } from './history-compaction.ts'
import { followHistory } from './history-lineage.ts'
import { compileSummary } from './history-summary.ts'
import { projectRequestInput } from './request-attachments.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext } from './thread-projections.ts'
import { recallEvents } from './thread-recall.ts'

test('an accepted image can take the budget from an earlier message that the request reuses', () => {
  const runId = RunId.make('images')
  const first = InputId.make('first')
  const second = InputId.make('second')
  const model = { imageInput: true, imageRequestByteLimit: 68 } as const

  const image = {
    _tag: 'InputQueued',
    delivery: 'Interrupt',
    mentions: [],
    attachments: [imageAttachment],
  } as const

  const events = sequenced([
    { ...image, inputId: first, text: 'first' },
    { _tag: 'InputAccepted', inputId: first, runId },
    { ...image, inputId: second, text: 'second' },
    { _tag: 'InputAccepted', inputId: second, runId },
  ])

  const saved = events.slice(0, 3)

  followHistory(undefined, saved)

  const earlier = modelContext(saved)

  followHistory(saved, events)

  const current = modelContext(events)

  expect(current.tail[0]).toBe(earlier.tail[0])

  expect(contextMessages(projectRequestInput(current, model))).toMatchObject([
    { attachments: [], text: expect.stringContaining('request image budget reached') },
    { attachments: [imageAttachment], text: 'second' },
  ])

  expect(contextMessages(projectRequestInput(earlier, model))).toMatchObject([
    { attachments: [imageAttachment], text: 'first' },
  ])
})

test('shares the newest-first budget across user input and failed cell output, including repeats', () => {
  const runId = RunId.make('run')
  const inputId = InputId.make('input')
  const toolCallId = ToolCallId.make('call')

  const events = sequenced([
    {
      _tag: 'InputQueued',
      inputId,
      delivery: 'Interrupt',
      text: 'check',
      mentions: [],
      attachments: [imageAttachment],
    },
    { _tag: 'InputAccepted', inputId, runId },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response'),
      item: { _tag: 'ToolCall', name: 'exec', toolCallId, arguments: {} },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Failed', message: 'partial' },
      cellDelivery: {
        cellId: CellId.make('cell'),
        status: 'Collected',
        images: [imageAttachment, imageAttachment],
      },
    },
  ])

  const context = modelContext(events)

  const model = {
    id: 'model',
    imageInput: true,
    imageRequestByteLimit: 136,
    contextWindow: 8192,
  } as const

  const sent = contextMessages(projectRequestInput(context, model))
  const textOnly = contextMessages(projectRequestInput(context, { imageInput: false }))

  expect(sent[0]).toMatchObject({
    attachments: [],
    text: 'check\n\n[Image not sent: "calibration.png" (request image budget reached).]',
  })

  expect(sent.at(-1)).toMatchObject({
    attachments: [imageAttachment, imageAttachment],
    outcome: { _tag: 'Failed', message: 'partial' },
  })

  expect(textOnly.at(-1)).toMatchObject({
    attachments: [],
    outcome: { _tag: 'Failed', message: expect.stringContaining('model does not accept images') },
  })

  expect(estimateContext({ events, model, systemPrompt: '', tools: [] }).tokens).toBe(3283)

  const summary = compileSummary({
    events,
    from: 3,
    until: 5,
    stored: { excerpts: [], dropped: 0 },
    budget: 2000,
    fileOperations: () => [],
  })

  expect(summary.summary).toContain(
    'exec: failed Image: "calibration.png" Image: "calibration.png"',
  )

  expect(summary.summary).not.toContain(imageAttachment.sha256)
})

test('sends only the omission note for an image without text that the request withholds', () => {
  const context = projectRequestInput(
    {
      summary: Option.none(),
      held: [],
      tail: [
        {
          _tag: 'Message',
          sequence: 1,
          runId: RunId.make('run'),
          message: { _tag: 'UserMessage', text: '', attachments: [imageAttachment], mentions: [] },
        },
      ],
    },
    { imageInput: false },
  )

  expect(context.tail).toMatchObject([
    {
      message: {
        attachments: [],
        text: '[Image not sent: "calibration.png" (model does not accept images).]',
      },
    },
  ])
})

test('adds one note per worker thread ID after the text and before the omission notes', () => {
  const text = 'Ask @Quote reopen test for the failing case and tell @Quote reopen test to rerun'

  const context = projectRequestInput(
    {
      summary: Option.none(),
      held: [],
      tail: [
        {
          _tag: 'Message',
          sequence: 1,
          runId: RunId.make('run'),
          message: {
            _tag: 'UserMessage',
            text,
            attachments: [imageAttachment],
            mentions: [
              { start: 4, end: 22, target: { _tag: 'Worker', thread: ThreadId.make('worker-1') } },
              { start: 53, end: 71, target: { _tag: 'Worker', thread: ThreadId.make('worker-1') } },
            ],
          },
        },
      ],
    },
    { imageInput: false },
  )

  expect(context.tail).toMatchObject([
    {
      message: {
        text: [
          text,
          '["@Quote reopen test" is your worker worker-1. Call message_worker with this ID to reach it.]',
          '[Image not sent: "calibration.png" (model does not accept images).]',
        ].join('\n\n'),
      },
    },
  ])
})

test('adds a note that names the stored skill path after the text', () => {
  const text = 'Run /testing on the reopen path'
  const path = '/work/quote"]\n/.agents/skills/testing/SKILL.md'

  const context = projectRequestInput(
    {
      summary: Option.none(),
      held: [],
      tail: [
        {
          _tag: 'Message',
          sequence: 1,
          runId: RunId.make('run'),
          message: {
            _tag: 'UserMessage',
            text,
            attachments: [],
            mentions: [
              {
                start: 4,
                end: 12,
                target: { _tag: 'Skill', name: 'testing', source: 'Project', path },
              },
            ],
          },
        },
      ],
    },
    { imageInput: false },
  )

  expect(context.tail).toMatchObject([
    {
      message: {
        text: `${text}\n\n["/testing" is the skill at "/work/quote\\"]\\n/.agents/skills/testing/SKILL.md". Read that file and follow it.]`,
      },
    },
  ])
})

test('spends the shared image budget in delivery order without reordering sibling results', () => {
  const runId = RunId.make('run')
  const responseId = ResponseId.make('siblings')
  const first = ToolCallId.make('first')
  const second = ToolCallId.make('second')

  const call = (toolCallId: ToolCallId) =>
    ({
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'ToolCall', name: 'exec', toolCallId, arguments: {} },
    }) as const

  const finished = (toolCallId: ToolCallId) =>
    ({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'done' },
      cellDelivery: {
        cellId: CellId.make('cell-' + toolCallId),
        status: 'Collected',
        images: [imageAttachment],
      },
    }) as const

  const events = sequenced([call(first), call(second), finished(second), finished(first)])
  const context = modelContext(events)
  const model = { imageInput: true, imageRequestByteLimit: 68 } as const
  const results = contextMessages(projectRequestInput(context, model)).slice(1)

  expect(results).toMatchObject([
    { toolCallId: 'first', attachments: [imageAttachment], outcome: { content: 'done' } },
    {
      toolCallId: 'second',
      attachments: [],
      outcome: {
        content: 'done\n\n[Image not sent: "calibration.png" (request image budget reached).]',
      },
    },
  ])
})

test('retains fresh image names but no recursive text when a cell also calls recall', () => {
  const runId = RunId.make('run')
  const cellId = CellId.make('cell')
  const toolCallId = ToolCallId.make('exec')

  const events = sequenced([
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response'),
      item: { _tag: 'ToolCall', name: 'exec', toolCallId, arguments: { code: 'secret-arguments' } },
    },
    { _tag: 'CellStarted', runId, toolCallId, cellId },
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId: ToolCallId.make('recall'),
      nested: { line: 1, name: 'recall', cellId, arguments: {} },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'secret-result' },
      cellDelivery: { cellId, status: 'Collected', images: [imageAttachment] },
    },
  ])

  const recalled = Result.getOrThrow(recallEvents(events, { sequence: 4 }))

  const { summary } = compileSummary({
    events,
    from: 1,
    until: 5,
    stored: { excerpts: [], dropped: 0 },
    budget: 2000,
    fileOperations: () => [],
  })

  expect(recalled).toContain('Image: "calibration.png"')
  expect(summary).toContain('Image: "calibration.png"')
  expect(recalled).not.toContain('secret-')
  expect(summary).not.toContain('secret-')
})
