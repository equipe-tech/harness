import { expect, test } from 'bun:test'

import { ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { appendHistory, followHistory } from './history-lineage.ts'
import { instructionPaths } from './instruction-paths.ts'
import { sequenced } from './thread-events.test-utils.ts'

const runId = RunId.make('read')
const responseId = ResponseId.make('files')

const call = (id: string, path: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId,
  item: { _tag: 'ToolCall', toolCallId: ToolCallId.make(id), name: 'read', arguments: path },
})

const finish = (id: string): ThreadEventData => ({
  _tag: 'ToolCallFinished',
  runId,
  toolCallId: ToolCallId.make(id),
  outcome: { _tag: 'Completed', content: 'ok' },
})

const delivery: ThreadEventData = {
  _tag: 'InstructionsLoaded',
  runId,
  files: [{ path: 'app/AGENTS.md', text: 'App rules', changed: false }],
}

const pathsForReads = () =>
  instructionPaths(({ arguments: path }) =>
    typeof path === 'string' ? [{ operation: 'Read', path }] : [],
  )

test('a new cut removes older deliveries but keeps a read that finished at the cut', () => {
  const paths = pathsForReads()

  const events = sequenced([
    call('old', 'app/main.ts'),
    finish('old'),
    delivery,
    call('kept', 'lib/index.ts'),
    finish('kept'),
    {
      _tag: 'HistoryCompacted',
      runId,
      firstKept: 5,
      reason: 'Trigger',
      summary: 'Read app',
      dropped: 0,
      excerpts: [],
    },
  ])

  const initial = events.slice(0, 5)

  followHistory(undefined, initial)

  expect(paths(initial).touched).toEqual(['app/main.ts', 'lib/index.ts'])

  const after = paths(appendHistory(initial, events.slice(5)))

  expect(after.touched).toEqual(['lib/index.ts'])
  expect([...after.delivered]).toEqual([])
})
