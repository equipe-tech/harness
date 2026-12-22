import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { MemoryError } from '@harness/contracts/memory'
import { threadCatalogLayer, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'

import { access, workspaceClient } from './attachments.fixture.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'
import { WorkspaceMemory } from './workspace-memory.ts'

test('only a live workspace can expose saved notes or accept a versioned update', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

      const options = {
        port: 0,
        token: access,
        workspace: previewWorkspace,
        folders: previewProjectFolders,
        memory: Layer.succeed(WorkspaceMemory, catalog.memory),
      }

      const live = yield* serveWorkspace({ ...options, execution: ThreadExecution.readOnly })
      const preview = yield* serveWorkspace(options)
      const client = yield* workspaceClient(live.url)
      const passive = yield* workspaceClient(preview.url)
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const runId = RunId.make('setup')
      const toolCallId = ToolCallId.make('compile')

      yield* store.appendBatch(id, [
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('response'),
          item: {
            _tag: 'ToolCall',
            name: 'exec_command',
            toolCallId,
            arguments: { cmd: 'hidden argument' },
          },
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId,
          outcome: { _tag: 'Failed', message: 'hidden output' },
        },
      ])

      const target = { project: cwd, thread: id }

      const page = {
        events: [
          {
            source: { thread: id, sequence: 2, revision: 0 },
            label: 'tool result of exec_command',
            excerpt: 'Call failed',
          },
        ],
      }

      expect(yield* client.GetMemoryEvidence(target)).toEqual(page)
      expect(yield* client.GetMemoryEvidence({ ...target, sequence: 2 })).toEqual(page)
      expect(yield* passive.GetMemoryEvidence(target)).toEqual({ events: [] })

      const { version } = yield* client.GetMemory({ project: cwd })
      const note = { kind: 'Preference', topic: 'Units', text: 'Metric', source: null } as const

      const request = { project: cwd, version, change: { _tag: 'Save', id: null, note } } as const

      const saved = yield* client.UpdateMemory(request)

      expect(saved.savedId).toBeTruthy()
      expect(saved.entries).toMatchObject([{ id: saved.savedId, text: 'Metric' }])

      expect(yield* Effect.flip(client.UpdateMemory(request))).toEqual(
        new MemoryError({ reason: 'Changed' }),
      )

      expect((yield* passive.GetMemory({ project: cwd })).entries).toEqual([])

      expect(
        yield* Effect.flip(passive.UpdateMemory({ ...request, version: saved.version })),
      ).toMatchObject({ reason: 'Unavailable' })

      expect((yield* client.GetMemory({ project: cwd })).version).toBe(saved.version)
    }),
  ))
