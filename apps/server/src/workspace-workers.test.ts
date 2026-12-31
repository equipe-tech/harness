import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { appendEvents, run, threadProject } from './scenario.test-utils.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const workers = ['worker-b', 'worker-a', 'worker-c'].map((id) => ThreadId.make(id))

const delegated = (worker: ThreadId, index: number): ThreadEventData => ({
  _tag: 'TaskDelegated',
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make(`call-${index}`),
  worker,
  task: `Task ${index}`,
  ...(index === 0 && {
    role: { name: 'reviewer', readOnly: true, instructions: 'Review the change.' },
    settings: { model: 'gpt-6.2-sol', thinking: 'high', speed: 'fast' },
  }),
})

test('marks worker threads with their coordinator and lists workers in delegation order', () =>
  run(
    Effect.gen(function* () {
      const { database, id: coordinator } = yield* threadProject

      yield* ThreadCatalog.use((catalog) =>
        Effect.forEach(workers, (worker) => catalog.prepareWorker(worker, coordinator)),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      yield* appendEvents(database, coordinator, workers.map(delegated))

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
      )

      const { threads } = yield* reader.readWorkspace()
      const detail = yield* reader.GetThread({ id: coordinator })

      expect(threads.map(({ id, coordinator: owner }) => [String(id), owner])).toEqual([
        [coordinator, undefined],
        ['worker-a', coordinator],
        ['worker-b', coordinator],
        ['worker-c', coordinator],
      ])

      expect(detail.workers?.map(String)).toEqual(['worker-b', 'worker-a', 'worker-c'])

      expect(detail.workerProfiles).toEqual([
        {
          id: ThreadId.make('worker-b'),
          name: 'reviewer',
          settings: { model: 'gpt-6.2-sol', thinking: 'high', speed: 'fast' },
        },
        { id: ThreadId.make('worker-a'), name: 'worker' },
        { id: ThreadId.make('worker-c'), name: 'worker' },
      ])
    }),
  ))
