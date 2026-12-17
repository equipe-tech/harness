import { expect, test } from 'bun:test'

import { CellId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { checkpointReads, restartReceipts } from './cell-recovery.ts'
import { runNote } from './run-notes.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { recoverCells } from './thread-projections.ts'

const cellId = CellId.make('lost')
const runId = RunId.make('interrupted')
const tools = ['read', 'search', 'exec_command'].map((name) => ({ name, help: '' }))

const start = {
  _tag: 'CellStarted',
  runId,
  cellId,
  toolCallId: ToolCallId.make('script'),
} as const

const end = { _tag: 'CellEnded', runId, cellId, status: 'InterruptedByRestart' } as const

const receipt = (name: string, line: number, content: string) => {
  const toolCallId = ToolCallId.make(name)
  const nested = { cellId, line }

  return {
    started: {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId,
      nested: { ...nested, name, arguments: { id: line } },
    },
    finished: {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      nested,
      outcome: { _tag: 'Completed', content },
    },
  } as const
}

const read = receipt('read', 2, 'old')
const search = receipt('search', 3, 'match')
const command = receipt('exec_command', 4, 'private output')

test('pairs concurrent reads in start order and excludes commands even when they succeeded', () => {
  const events = sequenced([
    start,
    read.started,
    search.started,
    command.started,
    search.finished,
    command.finished,
    read.finished,
    end,
  ])

  const recovered = restartReceipts(events, runId, cellId, tools)
  const mode = recovered?.historical

  expect(mode?.tools.map(({ name }) => name)).toEqual(['read', 'search'])

  expect(mode?.replay.reads).toEqual([
    { name: 'read', args: { id: 2 }, outcome: { _tag: 'Completed', content: 'old' } },
    { name: 'search', args: { id: 3 }, outcome: { _tag: 'Completed', content: 'match' } },
  ])

  expect(recovered?.report).toContain('[6] line 4 exec_command: Completed')
  expect(recovered?.report).not.toContain('private output')

  const other = restartReceipts(events, RunId.make('new'), cellId, tools)

  expect(other).toBeUndefined()
})

test('refuses ambiguous or already committed history instead of replaying a partial journal', () => {
  const refused = (events: ReadonlyArray<ThreadEventData>) =>
    restartReceipts(sequenced(events), runId, cellId, tools)?.historical === undefined

  expect(refused([start, read.started, read.finished, search.started, end])).toBe(true)
  expect(refused([start, read.started, read.finished, read.finished, end])).toBe(true)

  expect(refused([start, read.started, read.finished, end, search.started, search.finished])).toBe(
    true,
  )

  expect(
    refused([
      start,
      read.started,
      { ...read.finished, outcome: { _tag: 'Completed', content: { exit_code: 0 } } },
      end,
    ]),
  ).toBe(true)

  expect(
    refused([
      start,
      read.started,
      read.finished,
      command.started,
      { ...command.finished, outcome: { _tag: 'NotRunAfterRestart' } },
      end,
    ]),
  ).toBe(true)

  const committed = sequenced([
    start,
    read.started,
    read.finished,
    command.started,
    command.finished,
    { ...end, status: 'Completed' },
    end,
  ])

  const result = restartReceipts(committed, runId, cellId, tools)

  expect(result?.report).toContain('already ended (Completed)')
  expect(result?.report).toContain('[5] line 4 exec_command: Completed')
  expect(result?.historical).toBeUndefined()
})

test('tracks what the model collected even if the cell ended while the yield was spilling', () => {
  const yielded = {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: start.toolCallId,
    cellDelivery: { cellId, status: 'Yielded' },
    outcome: { _tag: 'Completed', content: 'partial' },
  } as const

  const ended = { ...end, status: 'Failed' } as const
  const before = sequenced([start, ended, yielded])

  const lost = { _tag: 'CellOutputLost', runId, cellId, status: 'Failed' } as const

  expect(recoverCells(before)).toEqual([lost])

  const recovered = sequenced([...before, lost])

  expect(recoverCells(recovered)).toEqual([])

  expect(runNote({ ...lost, sequence: 4, recordedAt: null }, new Map())?.message.text).toContain(
    'Cell lost ended (Failed).',
  )

  const report = restartReceipts(recovered, runId, cellId, tools)

  expect(report?.report).toContain('already ended (Failed)')
  expect(report?.historical).toBeUndefined()

  const after = sequenced([
    ...before,
    {
      ...yielded,
      toolCallId: ToolCallId.make('later'),
      cellDelivery: { cellId, status: 'Collected' },
      outcome: { _tag: 'Failed', message: 'recorded failure' },
    },
  ])

  expect(recoverCells(after)).toEqual([])
})

test('retains the source after a second restart without offering a replay of a replay', () => {
  const historical = sequenced([{ ...start, replayOf: CellId.make('source') }])
  const history = sequenced([...historical, ...recoverCells(historical)])
  const lost = history.at(-1)

  if (!lost) {
    throw new Error('Expected a recovery event.')
  }

  expect(runNote(lost, new Map())?.message.text).toContain('No live tools ran.')

  const result = restartReceipts(history, runId, cellId, tools)

  expect(result?.report).toContain('Use wait on source cell source.')
  expect(result?.historical).toBeUndefined()
})

test('reports recall outcomes without publishing an unusable recall sequence', () => {
  const recall = receipt('recall', 6, 'old result')

  const result = restartReceipts(
    sequenced([start, recall.started, recall.finished, end]),
    runId,
    cellId,
    tools,
  )

  expect(result?.report).toContain('(not recallable) line 6 recall: Completed')
  expect(result?.report).not.toContain('[3]')
})

test('recovers the original checkpoint and its reads when restart loses the uncollected output', () => {
  const args = {
    code: '// @exec: {"durable":true}\nconst a=await tools.read({id:2});await suspend();a',
  }

  const checkpoint = 'ad'.repeat(32)

  const before: ReadonlyArray<ThreadEventData> = [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('turn'),
      item: { _tag: 'ToolCall', name: 'exec', toolCallId: start.toolCallId, arguments: args },
    },
    start,
    read.started,
    read.finished,
    { ...end, status: 'Completed', checkpoint },
  ]

  const lost = recoverCells(sequenced(before))

  expect(lost).toEqual([{ _tag: 'CellOutputLost', runId, cellId, status: 'Completed' }])

  const contradictory = sequenced([
    ...before,
    { _tag: 'CellOutputLost', runId, cellId, status: 'Failed' },
  ])

  expect(checkpointReads(contradictory, runId, cellId, tools)).toBeUndefined()

  expect(checkpointReads(sequenced([...before, ...lost]), runId, cellId, tools)).toEqual({
    args,
    checkpoint,
    replay: {
      cellId,
      reads: [
        { name: 'read', line: 2, args: { id: 2 }, outcome: { _tag: 'Completed', content: 'old' } },
      ],
    },
  })
})

test('does not let a wait from a different run collect a lost result from a legacy journal', () => {
  const later = RunId.make('other')
  const wait = ToolCallId.make('wait')

  const history = sequenced([
    start,
    { ...end, status: 'Completed' },
    {
      _tag: 'ItemCompleted',
      runId: later,
      responseId: ResponseId.make('response'),
      item: { _tag: 'ToolCall', toolCallId: wait, name: 'wait', arguments: { cell_id: cellId } },
    },
    {
      _tag: 'ToolCallFinished',
      runId: later,
      toolCallId: wait,
      outcome: { _tag: 'Completed', content: 'Script completed.' },
    },
  ])

  expect(recoverCells(history)).toEqual([
    { _tag: 'CellOutputLost', runId, cellId, status: 'Completed' },
  ])
})
