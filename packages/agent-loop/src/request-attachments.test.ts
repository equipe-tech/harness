import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Option } from 'effect'

import { imageAttachment } from './attachment.fixture.ts'
import { estimateContext } from './history-compaction.ts'
import { compileSummary } from './history-summary.ts'
import { projectRequestInput } from './request-attachments.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext } from './thread-projections.ts'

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
