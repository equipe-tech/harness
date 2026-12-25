import { expect, test } from 'bun:test'

import { GroupThreads, ProjectGroups } from '@harness/contracts/coordination'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Struct } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'

import { workspaceHttp } from '../workspace-rpc.test-utils.ts'
import { ChangeThreadGroup } from './change-thread-group.ts'
import { WorkspaceClient } from './services/WorkspaceClient.ts'

const olderServer = RpcGroup.make(
  Rpc.make('GroupThreads', {
    payload: GroupThreads.mapFields(Struct.omit(['expectedName'])),
    success: ProjectGroups,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
)

test('reports a guarded rename that an older server refuses instead of crashing', async () => {
  let renamed = false

  const client = WorkspaceClient.layer.pipe(
    Layer.provide(workspaceHttp(olderServer)),
    Layer.provide(
      olderServer.toLayer({
        GroupThreads: () =>
          Effect.suspend(() => {
            renamed = true

            return Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
          }),
      }),
    ),
  )

  const rename = ChangeThreadGroup.make({
    request: {
      project: '/work/ledger',
      action: 'rename',
      group: 'shipping',
      expectedName: 'Shipping',
      name: 'Release',
    },
  })

  const failure = await rename.effect.pipe(
    Effect.flip,
    Effect.provide(ChangeThreadGroup.layer.pipe(Layer.provide(client))),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(failure).toMatchObject({ _tag: 'WorkspaceError', reason: 'Unavailable' })
  expect(renamed).toBe(false)
})
