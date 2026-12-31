import { expect, test } from 'bun:test'

import { CellId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { workToolServices } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer } from 'effect'

import { makeInheritanceSummaries } from './inheritance-summaries.ts'
import { appendEvents, createThread, run, threadProject } from './scenario.test-utils.ts'

test('the summary of an inherited history lists the files that the parent read or changed', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id: parent } = yield* threadProject
      const heir = yield* createThread(database, cwd)
      const runId = RunId.make('run')
      const cellId = CellId.make('cell')
      const exec = ToolCallId.make('exec')
      const read = ToolCallId.make('read')
      const patch = ToolCallId.make('patch')
      const input = '*** Begin Patch\n*** Add File: notes.md\n+note\n*** End Patch'

      yield* appendEvents(database, parent, [
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('response'),
          item: { _tag: 'ToolCall', toolCallId: exec, name: 'exec', arguments: 'edit()' },
        },
        { _tag: 'ToolCallStarted', runId, toolCallId: exec },
        { _tag: 'CellStarted', runId, cellId, toolCallId: exec },
        {
          _tag: 'ToolCallStarted',
          runId,
          toolCallId: read,
          nested: { cellId, line: 1, name: 'read', arguments: { path: 'plan.md' } },
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: read,
          nested: { cellId, line: 1 },
          outcome: { _tag: 'Completed', content: 'plan' },
        },
        {
          _tag: 'ToolCallStarted',
          runId,
          toolCallId: patch,
          nested: { cellId, line: 2, name: 'apply_patch', arguments: { input } },
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: patch,
          nested: { cellId, line: 2 },
          outcome: { _tag: 'Completed', content: 'Done.' },
        },
      ])

      const tools = yield* Layer.build(workToolServices(database))
      const summarize = yield* makeInheritanceSummaries(database, tools)
      const summary = yield* summarize(heir, { inherited: { from: parent, through: 7 } })

      expect(summary?.event.excerpts.filter(({ category }) => category === 'File')).toEqual([
        { category: 'File', source: 5, text: 'read: "plan.md"' },
        { category: 'File', source: 7, text: 'changed: "notes.md"' },
      ])
    }),
  ))
