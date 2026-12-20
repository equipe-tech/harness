import { expect, test } from 'bun:test'

import { ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Schema } from 'effect'

import { codeModeCatalog } from './code-mode-tools.ts'
import { appendHistory, followHistory } from './history-lineage.ts'
import { instructionPaths } from './instruction-paths.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { defineTool, registryFileOperations, ToolRegistry } from './tool-registry.ts'
import type { Tool } from './tool-registry.ts'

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

const reader = (directory: string) =>
  defineTool({
    name: 'read',
    description: 'Read a file',
    inputSchema: Schema.String,
    outputSchema: Schema.String,
    lockMode: 'shared',
    fileOperations: (file) => [{ operation: 'Read', path: `${directory}/${file}` }],
    run: () => Effect.succeed('ok'),
  })

test('replacing or removing a tool invalidates its projected file paths', () => {
  const first = reader('app')
  const catalog = codeModeCatalog([first.definition])
  const events = sequenced([call('file', 'main.ts'), finish('file')])

  followHistory(undefined, events)

  const paths = (...tools: ReadonlyArray<Tool>) =>
    instructionPaths(registryFileOperations(catalog.workTools(ToolRegistry.make(tools))))

  const original = paths(first)

  expect(original(events).touched).toEqual(['app/main.ts'])
  expect(paths(reader('lib'))(events).touched).toEqual(['lib/main.ts'])
  expect(paths()(events).touched).toEqual([])
  expect(original(events).touched).toEqual(['app/main.ts'])
})

test('a later delivery and file read leave a pending request unchanged', () => {
  const paths = pathsForReads()

  const events = sequenced([
    call('first', 'app/main.ts'),
    call('second', 'lib/index.ts'),
    finish('second'),
    delivery,
    finish('first'),
  ])

  const initial = events.slice(0, 3)

  followHistory(undefined, initial)

  const pending = paths(initial)
  const next = paths(appendHistory(initial, events.slice(3)))

  expect(next.touched).toEqual(['lib/index.ts', 'app/main.ts'])
  expect([...next.delivered]).toEqual([['app/AGENTS.md', 'App rules']])
  expect(pending.touched).toEqual(['lib/index.ts'])
  expect([...pending.delivered]).toEqual([])
})

test('a shared completion cannot carry paths between two branches', () => {
  const paths = pathsForReads()
  const root: ReadonlyArray<ThreadEvent> = []
  const left = sequenced([call('file', 'left.ts'), finish('file')])
  const right = [...sequenced([call('file', 'right.ts')]), ...left.slice(1)]

  followHistory(undefined, root)

  expect(paths(appendHistory(root, left)).touched).toEqual(['left.ts'])
  expect(paths(appendHistory(root, right)).touched).toEqual(['right.ts'])
})

test('a late definition replaces the paths of a completed call', () => {
  const paths = pathsForReads()
  const events = sequenced([call('file', 'old.ts'), finish('file'), call('file', 'new.ts')])
  const initial = events.slice(0, 2)

  followHistory(undefined, initial)

  expect(paths(initial).touched).toEqual(['old.ts'])
  expect(paths(appendHistory(initial, events.slice(2))).touched).toEqual(['new.ts'])
})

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
