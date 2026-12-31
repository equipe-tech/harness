import { expect, test } from 'bun:test'

import type { ThreadSessionState } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Struct } from 'effect'
import { Query } from 'effect/ui'

import { asking } from '../App.room-questions.fixture.ts'
import { workspaceHttp, workspaceRequests } from '../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { GetMemberQuestion } from './GetMemberQuestion.ts'

const question = (session: ThreadSessionState, sequence: number) => {
  const rpc = workspaceRequests('GetThreadSession')

  return GetMemberQuestion.get({ thread: session.id, sequence }).pipe(
    Effect.provide(
      Layer.merge(Query.layer(), GetMemberQuestion.layer).pipe(
        Layer.provide(WorkspaceClient.layer),
        Layer.provide(workspaceHttp(rpc)),
        Layer.provide(rpc.toLayer({ GetThreadSession: () => Effect.succeed(session) })),
      ),
    ),
  )
}

test('a stale session cannot offer the previous question for a newer waiting alert', async () => {
  const failure = await question(asking('API', 1, 4), 8).pipe(Effect.flip, Effect.runPromise)

  expect(failure.reason).toBe('NotFound')
})

test('a new question cannot appear under an older waiting alert', async () => {
  const failure = await question(asking('API', 1, 8), 4).pipe(Effect.flip, Effect.runPromise)

  expect(failure.reason).toBe('NotFound')
})

test('a session without the question sequence cannot supply a room form', async () => {
  const session = Struct.omit(asking('API', 1, 4), ['alert'])

  const failure = await question(session, 4).pipe(Effect.flip, Effect.runPromise)

  expect(failure.reason).toBe('NotFound')
})

test('later activity in the session keeps the selected question available', async () => {
  const session = { ...asking('API', 1, 4), sequence: 7 }

  expect(await Effect.runPromise(question(session, 4))).toMatchObject({ toolCallId: 'ask-API-4' })
})
