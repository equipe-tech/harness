import { expect, test } from 'bun:test'

import { RunId, ToolCallId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { PendingQuestion } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { explainTeamRefusal } from './thread-reply.ts'

const question: PendingQuestion = {
  runId: RunId.make('run'),
  toolCallId: ToolCallId.make('instance'),
  questions: [
    { question: 'Use this group?', field: 'SingleChoice', options: [{ label: 'Use this group' }] },
  ],
}

const refusal = (pendingQuestion: PendingQuestion) =>
  Effect.fail(new WorkspaceError({ reason: 'InvalidInput' })).pipe(
    explainTeamRefusal(Effect.succeed({ pendingQuestion })),
    Effect.flip,
    Effect.runPromise,
  )

test('explains a refusal when a team question opened after the thread was read', async () => {
  expect(await refusal({ ...question, team: 'Confirm' })).toMatchObject({
    _tag: 'CommandError',
    message: expect.stringContaining('in the web or desktop app: harness open'),
  })

  expect(await refusal(question)).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidInput' })
})
