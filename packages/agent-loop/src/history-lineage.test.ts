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
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

import { appendHistory, followHistory, historyPrefix, operationalState } from './history-lineage.ts'
import { windowStart } from './history-scan.ts'
import {
  latestResponseSequence,
  pendingThreadWaits,
  threadWaitReady,
  unseenThreadWaits,
  waitThreadName,
} from './thread-coordination.ts'
import { sequenced } from './thread-events.test-utils.ts'
import {
  contextMessages,
  modelContext,
  openCommandSessions,
  pendingInput,
  recoverCells,
  recoveryEvents,
  requiredAccount,
  submittedInput,
  withAcceptedInput,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { delegatedWorkers, projectThreadRun } from './thread-status.ts'

const runId = RunId.make('run')
const inputId = InputId.make('queued')

const queued = (account: string): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId,
  text: 'Start',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
  account,
})

const held = (data: ReadonlyArray<ThreadEventData>) => {
  const events = sequenced(data)

  followHistory(undefined, events)

  return events
}

const sequencedAfter = (
  offset: number,
  data: ReadonlyArray<ThreadEventData>,
): ReadonlyArray<ThreadEvent> =>
  data.map((event, index) => ({ ...event, sequence: offset + index, recordedAt: null }))

const accountOf = ({ account }: PendingInput) => account

const trackEventReads = (events: ReadonlyArray<ThreadEvent>) => {
  const reads: Array<number> = []

  for (const [index, event] of events.entries()) {
    Object.defineProperty(events, index, {
      get() {
        reads.push(index)

        return event
      },
    })
  }

  return reads
}

test('a request between two appended events sees only the input queued at that point', () => {
  const events = sequenced([
    queued('first'),
    { _tag: 'InputAccepted', runId, inputId },
    { _tag: 'RunEnded', runId },
    queued('second'),
    { _tag: 'InputAccepted', runId, inputId },
  ])

  const first = events.slice(0, 1)

  followHistory(undefined, first)

  const ended = appendHistory(first, events.slice(1, 3))
  const current = appendHistory(ended, events.slice(3))

  const queuedPrefix = historyPrefix(current, 1)
  const endedPrefix = historyPrefix(current, 3)

  expect(queuedPrefix).toBe(first)
  expect(endedPrefix).toBe(ended)
  expect(pendingInput(queuedPrefix).map(accountOf)).toEqual(['first'])
  expect(pendingInput(endedPrefix)).toEqual([])
  expect(pendingInput(historyPrefix(current, 4)).map(accountOf)).toEqual(['second'])
  expect(pendingInput(current)).toEqual([])
})

test('a reused command session keeps its owner and opening order on each branch', () => {
  const retry = RunId.make('retry')

  const events = sequenced([
    { _tag: 'CommandSessionOpened', runId, sessionId: 8 },
    { _tag: 'CommandSessionOpened', runId, sessionId: 2 },
    { _tag: 'CommandSessionClosed', runId, sessionId: 8, reason: 'Lost' },
    { _tag: 'CommandSessionOpened', runId: retry, sessionId: 8 },
    { _tag: 'CommandSessionClosed', runId, sessionId: 2, reason: 'Exited' },
  ])

  expect([...openCommandSessions(events)]).toEqual([[8, retry]])

  const parent = events.slice(0, 2)

  followHistory(undefined, parent)

  const closed = appendHistory(parent, events.slice(2, 3))
  const reopened = appendHistory(closed, events.slice(3, 4))
  const replaced = appendHistory(parent, events.slice(3, 4))

  openCommandSessions(reopened).clear()

  const reads = trackEventReads(reopened)

  expect([...openCommandSessions(parent)]).toEqual([
    [8, runId],
    [2, runId],
  ])

  expect([...openCommandSessions(closed)]).toEqual([[2, runId]])

  expect([...openCommandSessions(reopened)]).toEqual([
    [2, runId],
    [8, retry],
  ])

  expect(reads).toEqual([])

  expect([...openCommandSessions(replaced)]).toEqual([
    [8, retry],
    [2, runId],
  ])

  expect([...openCommandSessions(appendHistory(reopened, events.slice(4)))]).toEqual([[8, retry]])
})

const endedAt = (sequence: number): ThreadEvent => ({
  _tag: 'RunEnded',
  runId,
  sequence,
  recordedAt: null,
})

test('the retained window starts at the first sequence at or beyond the cut', () => {
  const events = [2, 4, 12, 16, 20].map(endedAt)

  followHistory(undefined, events)

  expect(windowStart(events, 1)).toBe(0)
  expect(windowStart(events, 10)).toBe(2)
  expect(windowStart(events, 16)).toBe(3)
  expect(windowStart(events, 21)).toBe(5)
})

const reply = (id: string, text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make(id),
  item: { _tag: 'AssistantText', text },
})

test('two continuations of the same history keep their own messages at the same sequence', () => {
  const initial = held([queued('first')])

  const branch = (text: string) => {
    const next = [...initial, { ...reply('reply', text), sequence: 2, recordedAt: null }]

    followHistory(initial, next)

    return next
  }

  const first = branch('One')
  const before = modelContext(first)
  const ended = [...first, { _tag: 'RunEnded', runId, sequence: 3, recordedAt: null } as const]

  followHistory(first, ended)

  const after = modelContext(ended)

  expect(after.tail[0]).toBe(before.tail[0])
  expect(contextMessages(after)).toMatchObject([{ items: [{ text: 'One' }] }])
  expect(contextMessages(modelContext(branch('Two')))).toMatchObject([{ items: [{ text: 'Two' }] }])
})

test('a committed response reuses earlier entries without replaying a planned acceptance', () => {
  const committed = sequenced([
    reply('first', 'Earlier'),
    queued('first'),
    reply('second', 'Committed'),
  ])

  const saved = committed.slice(0, 2)

  followHistory(undefined, saved)

  const planned = modelContext(withAcceptedInput(saved, pendingInput(saved), runId))

  expect(contextMessages(planned)).toMatchObject([
    { items: [{ text: 'Earlier' }] },
    { _tag: 'UserMessage', text: 'Start' },
  ])

  followHistory(saved, committed)

  const current = modelContext(committed)

  expect(current.tail[0]).toBe(planned.tail[0])

  expect(contextMessages(current)).toEqual([
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('first'),
      items: [{ _tag: 'AssistantText', text: 'Earlier' }],
    },
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('second'),
      items: [{ _tag: 'AssistantText', text: 'Committed' }],
    },
  ])
})

test('a shared last event cannot import pending input from a different prefix', () => {
  const original = held([queued('first'), { _tag: 'RunEnded', runId }])
  const alternate = [...sequenced([queued('second')]), ...original.slice(1)]

  expect(pendingInput(alternate).map(accountOf)).toEqual(['second'])
  expect(pendingInput(original).map(accountOf)).toEqual(['first'])
})

test('requeuing the same input preserves the account of its original submission', () => {
  const events = held([
    queued('first'),
    { _tag: 'InputWithdrawn', inputId },
    queued('second'),
    { _tag: 'InputAccepted', runId, inputId },
  ])

  expect(requiredAccount(events, runId)).toBe('first')
  expect(submittedInput(events, inputId)).toMatchObject({ _tag: 'InputQueued', account: 'first' })
})

test('delegated workers retain their first appearance after closing and delegating again', () => {
  const toolCallId = ToolCallId.make('review')

  const review = {
    _tag: 'TaskDelegated',
    runId,
    toolCallId,
    worker: ThreadId.make('reviewer'),
    task: 'Review the patch',
  } as const

  const events = sequenced([
    { _tag: 'InputAccepted', runId, inputId },
    review,
    { _tag: 'TaskFinished', runId, toolCallId },
    { ...review, toolCallId: ToolCallId.make('test'), worker: ThreadId.make('tester') },
    { ...review, toolCallId: ToolCallId.make('second-review') },
  ])

  const started = events.slice(0, 1)

  followHistory(undefined, started)

  const closed = appendHistory(started, events.slice(1, 3))
  const current = appendHistory(closed, events.slice(3))
  const reads = trackEventReads(started)

  expect(delegatedWorkers(started)).toEqual([])
  expect(reads).toEqual([])
  expect(delegatedWorkers(closed)).toEqual([ThreadId.make('reviewer')])
  expect(delegatedWorkers(current)).toEqual([ThreadId.make('reviewer'), ThreadId.make('tester')])
})

test('a tool item arriving after run end still receives a recovery result', () => {
  const toolCallId = ToolCallId.make('late')

  const events = held([
    { _tag: 'RunEnded', runId },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response'),
      item: { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: { code: '1' } },
    },
  ])

  expect(recoveryEvents(events)).toEqual([
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'NotRunAfterRestart' } },
  ])
})

test('incremental operational state resolves run lifecycle, responses and absent waits without scanning history', () => {
  const nextRun = RunId.make('next-run')
  const responseId = ResponseId.make('resp-1')

  const events = sequenced([
    queued('first'),
    { _tag: 'InputAccepted', runId, inputId },
    reply('resp-1', 'Done'),
    {
      _tag: 'ResponseEnded',
      runId,
      responseId,
      decision: 'End',
      model: 'test',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 100,
    },
    { _tag: 'RunEnded', runId },
    { _tag: 'InputAccepted', runId: nextRun, inputId: InputId.make('second') },
  ])

  const base = events.slice(0, 5)

  followHistory(undefined, base)

  const current = appendHistory(base, events.slice(5))
  const reads = trackEventReads(current)

  expect(projectThreadRun(current)).toEqual({ runId: nextRun, lastRunId: nextRun })
  expect(latestResponseSequence(current, runId)).toBe(4)
  expect(latestResponseSequence(current, nextRun)).toBe(0)
  expect(pendingThreadWaits(current)).toEqual([])
  expect(unseenThreadWaits(current, nextRun, 0)).toEqual([])
  expect(reads).toEqual([])
})

test('incremental operational state isolates waits, notices and lifecycle transitions across bifurcated branches', () => {
  const branchARun = RunId.make('branch-a')
  const branchBRun = RunId.make('branch-b')
  const waitCall = ToolCallId.make('wait-1')
  const noticeId = NoticeId.make('notice-1')
  const peer = ThreadId.make('peer')

  const trunk = held([
    queued('first'),
    { _tag: 'InputAccepted', runId, inputId },
    reply('trunk-resp', 'Trunk'),
    { _tag: 'RunEnded', runId },
  ])

  const branchAEvents = sequencedAfter(trunk.length + 1, [
    { _tag: 'ThreadNoticeQueued', notice: noticeId, source: peer, text: 'Peer update' },
    { _tag: 'InputAccepted', runId: branchARun, inputId: InputId.make('in-a') },
    {
      _tag: 'ItemCompleted',
      runId: branchARun,
      responseId: ResponseId.make('resp-a'),
      item: {
        _tag: 'ToolCall',
        toolCallId: waitCall,
        name: waitThreadName,
        arguments: { request: 'req-a' },
      },
    },
    { _tag: 'ToolCallStarted', runId: branchARun, toolCallId: waitCall },
    {
      _tag: 'ResponseEnded',
      runId: branchARun,
      responseId: ResponseId.make('resp-a'),
      decision: 'End',
      model: 'test',
      usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 120,
    },
    {
      _tag: 'ToolCallFinished',
      runId: branchARun,
      toolCallId: waitCall,
      outcome: { _tag: 'Completed', content: 'ready' },
    },
    { _tag: 'RunPaused', runId: branchARun, reason: 'RateLimited', message: 'slow down' },
  ])

  const branchBEvents = sequencedAfter(trunk.length + 1, [
    { _tag: 'InputAccepted', runId: branchBRun, inputId: InputId.make('in-b') },
    { _tag: 'RunCancelled', runId: branchBRun },
  ])

  const branchAOpen = appendHistory(trunk, branchAEvents.slice(0, 4))
  const branchAReady = appendHistory(branchAOpen, branchAEvents.slice(4, 6))
  const branchAPaused = appendHistory(branchAReady, branchAEvents.slice(6))
  const branchBCancelled = appendHistory(trunk, branchBEvents)

  expect(pendingThreadWaits(branchAOpen)).toEqual([
    { runId: branchARun, toolCallId: waitCall, request: 'req-a' },
  ])

  expect(threadWaitReady(branchAReady, branchARun)).toBe(true)

  expect(unseenThreadWaits(branchAReady, branchARun, 9)).toMatchObject([
    { toolCallId: waitCall, sequence: 10, late: true },
  ])

  expect(projectThreadRun(branchAPaused)).toEqual({
    runId: branchARun,
    lastRunId: branchARun,
    failure: { reason: 'RateLimited', message: 'slow down' },
  })

  expect(operationalState(branchAPaused)?.notices.has(noticeId)).toBe(true)

  expect(projectThreadRun(branchBCancelled)).toEqual({ lastRunId: branchBRun })
  expect(pendingThreadWaits(branchBCancelled)).toEqual([])
  expect(unseenThreadWaits(branchBCancelled, branchBRun, 0)).toEqual([])

  const reads = trackEventReads(branchBCancelled)

  expect(unseenThreadWaits(branchBCancelled, branchARun, 0)).toEqual([])
  expect(reads).toEqual([])
  expect(latestResponseSequence(branchBCancelled, branchARun)).toBe(0)
  expect(operationalState(branchBCancelled)?.notices.size).toBe(0)
  expect(projectThreadRun(trunk)).toEqual({ lastRunId: runId, completedSequence: 4 })
})

test('incremental operational state preserves recovery transitions for a paused run with a nested call', () => {
  const cellId = CellId.make('cell-1')
  const outerCall = ToolCallId.make('exec-1')
  const nestedCall = ToolCallId.make('nested-1')

  const notice = {
    notice: NoticeId.make('notice-read'),
    source: ThreadId.make('peer'),
    text: 'Note',
  }

  let tracked = held([{ _tag: 'ThreadNoticeQueued', ...notice }])

  const events = sequencedAfter(2, [
    { _tag: 'InputAccepted', runId, inputId },
    { _tag: 'ThreadNoticeRead', runId, ...notice, sentAt: 1 },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('resp-rec'),
      item: { _tag: 'ToolCall', toolCallId: outerCall, name: 'exec', arguments: { code: '1' } },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId: outerCall },
    { _tag: 'CellStarted', runId, cellId, toolCallId: outerCall },
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId: nestedCall,
      nested: { cellId, line: 1, name: 'read', arguments: { path: 'a.ts' } },
    },
    { _tag: 'RunPaused', runId, reason: 'StreamFailed', message: 'drop' },
  ])

  for (const event of events) {
    tracked = appendHistory(tracked, [event])
  }

  const outcome = { _tag: 'InterruptedByRestart' } as const

  expect(operationalState(tracked)?.notices.size).toBe(0)

  expect(projectThreadRun(tracked)).toEqual({
    runId,
    lastRunId: runId,
    failure: { reason: 'StreamFailed', message: 'drop' },
  })

  expect(recoveryEvents(tracked)).toEqual([
    { _tag: 'ToolCallFinished', runId, toolCallId: outerCall, outcome },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: nestedCall,
      nested: { cellId, line: 1 },
      outcome,
    },
  ])

  expect(recoverCells(tracked)).toEqual([
    { _tag: 'CellEnded', cellId, runId, status: 'InterruptedByRestart' },
  ])
})
