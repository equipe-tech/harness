import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'
import { Query } from 'effect/ui'

import { asking } from '../App.room-questions.fixture.ts'
import { workspaceHttp, workspaceRequests } from '../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { GetMemberQuestion } from './GetMemberQuestion.ts'

test('a stale session cannot offer the previous question for a newer waiting alert', async () => {
  const session = asking('API', 1, 4)
  const rpc = workspaceRequests('GetThreadSession')

  const failure = await GetMemberQuestion.get({ thread: session.id, sequence: 8 }).pipe(
    Effect.flip,
    Effect.provide(
      Layer.merge(Query.layer(), GetMemberQuestion.layer).pipe(
        Layer.provide(WorkspaceClient.layer),
        Layer.provide(workspaceHttp(rpc)),
        Layer.provide(rpc.toLayer({ GetThreadSession: () => Effect.succeed(session) })),
      ),
    ),
    Effect.runPromise,
  )

  expect(failure.reason).toBe('NotFound')
})
