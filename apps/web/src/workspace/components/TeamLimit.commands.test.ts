import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'

import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { ChangePauses } from './TeamLimit.ts'

const requests = workspaceRequests('SubmitThreadInput', 'SetQuotaResume')

const pause = (thread: string, stopSequence: number) => ({
  thread: ThreadId.make(thread),
  runId: RunId.make('run'),
  stopSequence,
  percent: 80,
  account: 'work',
  window: 300,
  resetsAt: 9000,
})

test('each action reaches every paused agent, and a refusal names only its own', async () => {
  const sent: Array<unknown> = []

  const commands = ChangePauses.layer.pipe(
    Layer.provide(WorkspaceClient.layer),
    Layer.provide(workspaceHttp(requests)),
    Layer.provide(
      requests.toLayer({
        SubmitThreadInput: (request) => {
          sent.push({ ...request })

          return request.id === 'web'
            ? Effect.fail(new WorkspaceError({ reason: 'InvalidAccount' }))
            : Effect.succeed(request.inputId)
        },
        SetQuotaResume: (request) => Effect.sync(() => void sent.push({ ...request })),
      }),
    ),
  )

  const saved = { ...pause('api', 4), schedule: { token: 'saved', resetsAt: 9000 } }

  const failed = await Effect.gen(function* () {
    const members = [pause('api', 4), pause('web', 7)]
    const refused = yield* ChangePauses.make({ action: 'Continue', members }).effect

    yield* ChangePauses.make({ action: 'Schedule', members: [pause('api', 4)] }).effect

    yield* ChangePauses.make({ action: 'Cancel', members: [saved] }).effect

    return refused
  }).pipe(Effect.provide(commands), Effect.scoped, Effect.runPromise)

  const target = { id: 'api', runId: 'run', stopSequence: 4 }

  expect(failed).toEqual(['["web",7,null]'])

  expect(sent).toEqual([
    { id: 'api', inputId: 'continue:run:4', text: '', continuation: true },
    { id: 'web', inputId: 'continue:run:7', text: '', continuation: true },
    { ...target, change: { _tag: 'Schedule', resetsAt: 9000 } },
    { ...target, change: { _tag: 'Cancel', token: 'saved' } },
  ])
})
