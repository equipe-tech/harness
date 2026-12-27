import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Option, Result } from 'effect'

import { imageAttachment } from './attachment.fixture.ts'
import { estimateContext } from './history-compaction.ts'
import { appendHistory, followHistory } from './history-lineage.ts'
import { compileSummary } from './history-summary.ts'
import { projectRequestInput } from './request-attachments.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext } from './thread-projections.ts'
import { recallEvents } from './thread-recall.ts'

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

test('keeps escaped identities in history and explains the limited access in requests', () => {
  const runId = RunId.make('run')
  const inputId = InputId.make('input')
  const text = '@A"]] @B[['

  const events = sequenced([
    {
      _tag: 'InputQueued',
      inputId,
      text,
      delivery: 'Interrupt',
      attachments: [],
      mentions: [
        { start: 0, end: 5, target: { _tag: 'Thread', thread: ThreadId.make('a"]]/b') } },
        { start: 6, end: 10, target: { _tag: 'Group', group: 'team%/]]' } },
      ],
    },
    { _tag: 'InputAccepted', inputId, runId },
  ])

  const context = modelContext(events)

  const projected = contextMessages(projectRequestInput(context, { imageInput: false }))

  const history =
    text +
    '\n\n' +
    String.raw`["@A\"\u005d\u005d" is [[thread:a%22%5D%5D%2Fb]].]` +
    '\n\n' +
    String.raw`["@B\u005b\u005b" is [[group:team%25%2F%5D%5D]].]`

  expect(projected).toMatchObject([
    { text: expect.stringContaining('tools.recall({sessions:{group:"ID"}})') },
  ])

  expect(projected).toMatchObject([
    { text: expect.stringContaining('tools.recall({log:{thread:"ID",search:"words"}})') },
  ])

  expect(projected).toMatchObject([{ text: expect.stringContaining(history) }])
  expect(Result.getOrThrow(recallEvents(events, { sequence: 1 }))).toContain(history)

  expect(
    compileSummary({
      events,
      from: 1,
      until: 3,
      stored: { excerpts: [], dropped: 0 },
      budget: 2000,
      fileOperations: () => [],
    }).excerpts,
  ).toMatchObject([{ text: history }])
})

test('treats a written group as a reference only outside a mention label', () => {
  const runId = RunId.make('run')
  const text = '@[[group:hidden]]'

  const message = (suffix: string) => ({
    _tag: 'Message' as const,
    sequence: 1,
    runId,
    message: {
      _tag: 'UserMessage' as const,
      text: text + suffix,
      attachments: [],
      mentions: [
        { start: 0, end: 17, target: { _tag: 'File' as const, path: '[[group:hidden]]' } },
      ],
    },
  })

  const context = {
    summary: Option.none(),
    held: [],
    tail: [message(''), message(' [[group:team]]')],
  }

  expect(contextMessages(projectRequestInput(context, { imageInput: false }))).toMatchObject([
    { text },
    { text: expect.stringContaining('tools.recall({sessions:{group:"ID"}})') },
  ])
})

test('counts a referenced prefix the same way in the sent request and the next measured estimate', () => {
  const runId = RunId.make('run')
  const inputId = InputId.make('input')
  const next = InputId.make('next')
  const model = { id: 'model', imageInput: false, contextWindow: 1000 } as const

  const events = sequenced([
    {
      _tag: 'InputQueued',
      inputId,
      text: '[[group:team]]',
      mentions: [],
      attachments: [],
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId, runId },
    {
      _tag: 'ResponseEnded',
      runId,
      responseId: ResponseId.make('answer'),
      model: 'model',
      usage: { input: 75, cacheRead: 0, cacheWrite: 0, output: 0 },
      promptCharacters: 2,
    },
    { _tag: 'RunEnded', runId },
    {
      _tag: 'InputQueued',
      inputId: next,
      text: 'Next',
      mentions: [],
      attachments: [],
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId: next, runId: RunId.make('later') },
  ])

  const first = events.slice(0, 2)

  followHistory(undefined, first)

  const sent = contextMessages(projectRequestInput(modelContext(first), model))
  const appended = appendHistory(first, events.slice(2))
  const request = { model, systemPrompt: '', tools: [] }
  const measured = estimateContext({ ...request, events: appended })

  expect(sent).toMatchObject([
    { text: expect.stringContaining('Later runs need a new reference.') },
  ])

  expect(contextMessages(projectRequestInput(modelContext(appended), model)).slice(0, 1)).toEqual([
    ...sent,
  ])

  expect(estimateContext({ ...request, events: first }).tokens).toBe(72)
  expect(measured).toEqual({ tokens: 85, charactersPerToken: 3.888 })
})

test('names the group and drops the image of the same message for a model without images', () => {
  const inputId = InputId.make('input')

  const events = sequenced([
    {
      _tag: 'InputQueued',
      inputId,
      text: '@Team',
      delivery: 'Interrupt',
      attachments: [imageAttachment],
      mentions: [{ start: 0, end: 5, target: { _tag: 'Group', group: 'team' } }],
    },
    { _tag: 'InputAccepted', inputId, runId: RunId.make('run') },
  ])

  const [message] = contextMessages(
    projectRequestInput(modelContext(events), { imageInput: false }),
  )

  expect(message).toMatchObject({
    attachments: [],
    text: expect.stringMatching(
      /\["@Team" is \[\[group:team\]\]\.\][^]*\[Image not sent: "calibration\.png" \(model does not accept images\)\.\]$/u,
    ),
  })
})
