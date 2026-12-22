import { expect, test } from 'bun:test'

import { Effect, Layer, Stream } from 'effect'

import { previewPullRequests } from './preview-pull-requests.ts'
import { previewWorkspace } from './preview-workspace.ts'
import { PullRequests } from './pull-requests.ts'
import { run } from './scenario.test-utils.ts'
import { WorkspaceReader } from './workspace.ts'

test('gives every preview thread an environment and an idle thread a mergeable stack', () =>
  run(
    Effect.gen(function* () {
      const reader = yield* WorkspaceReader
      const service = yield* PullRequests
      const { threads } = yield* reader.readWorkspace()

      const environments = yield* Effect.forEach(threads, ({ id }) =>
        service.watch(id).pipe(Stream.take(1), Stream.runCollect),
      )

      expect(environments.map(([environment]) => environment?.id)).toEqual(
        threads.map(({ id }) => id),
      )

      expect(threads.find(({ id }) => id === 'background-server')?.status).toBe('Idle')

      expect(environments.flat().find(({ id }) => id === 'background-server')).toMatchObject({
        pullRequests: [
          {
            restack: null,
            pullRequest: {
              state: 'Open',
              canMerge: true,
              merge: 'Clean',
              stack: { position: 2, layers: [{ merge: 'Clean' }, { merge: 'Clean' }] },
            },
          },
        ],
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          previewPullRequests(0).pipe(Layer.provide(previewWorkspace)),
          previewWorkspace,
        ),
      ),
    ),
  ))
