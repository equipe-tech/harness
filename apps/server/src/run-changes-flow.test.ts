import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Logger, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, watch, workspaceClient } from './attachments.fixture.ts'
import { previewProjectFolders } from './preview-workspace.ts'
import { snapshotProject, writeFile } from './run-snapshot.fixture.ts'
import { createThread, run } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import { localWorkspace } from './workspace.ts'

test('a watching client learns of the changes of a finished run and reads their diff', () => {
  const logged: Array<unknown> = []

  const logger = Logger.make(({ message }) => {
    logged.push(message)
  })

  return run(
    Effect.gen(function* () {
      const { root, project } = yield* snapshotProject
      const database = join(root, 'threads.sqlite')
      const id = yield* createThread(database, project)
      const authority = yield* makeThreadAuthority

      const provider = scriptedProvider([
        () =>
          Stream.make(
            toolCall('exec', 'write', {
              code: 'await tools.exec_command({ cmd: "echo agent > agent.txt", shell: "/bin/sh", login: false })',
            }),
            responseEnded('ToolUse'),
          ),
        () => Stream.make(assistantText('Wrote the file.'), responseEnded()),
      ])

      const { url } = yield* serveWorkspace({
        port: 0,
        token: access,
        workspace: localWorkspace(database, authority),
        folders: previewProjectFolders,
        execution: threadExecutionLayer(database, authority, () => provider.layer).pipe(
          Layer.provide(BunServices.layer),
        ),
      })

      const rpc = yield* workspaceClient(url)

      yield* writeFile(join(project, 'user.txt'), 'user\n')

      yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('write'), text: 'Write a file.' })

      const settled = yield* watch(url, id).pipe(
        Stream.filter(({ changesRevision }) => changesRevision !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      )

      const changes = yield* rpc.GetRunChanges({ id })
      const [change] = changes

      expect(settled.status).toBe('Done')
      expect(changes).toMatchObject([{ files: 1, additions: 1, deletions: 0 }])

      if (change === undefined) {
        return
      }

      const { files } = yield* rpc.GetRunFiles({ id, runId: change.runId })

      expect(files).toMatchObject([{ path: 'agent.txt', state: 'Added', additions: 1 }])
      expect(files[0]?.patch).toContain('+agent')
      expect(JSON.stringify(logged)).not.toContain('files of a run')
    }).pipe(Effect.provide(Logger.layer([logger]))),
  )
})
