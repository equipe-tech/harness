import { expect } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import type { AgentRequester } from '@harness/agent-loop/run-cancellation'
import type { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer } from 'effect'

import type { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import type { ownedCheckout } from './checkout-recovery.fixture.ts'
import { pollUntil, threadProject } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const inputId = InputId.make('request')
const runId = RunId.make('requested')
const origin = { thread: ThreadId.make('sender'), request: inputId, kind: 'Request' } as const
const text = 'Review the contract.'

export const queued = {
  _tag: 'InputQueued',
  inputId,
  text,
  origin,
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
} as const

export const accepted = { _tag: 'InputAccepted', inputId, runId } as const

export const deliveryFixture = (
  provider: ReturnType<typeof scriptedProvider>,
  coordination?: ThreadCoordination['Service'],
  checkout?: Effect.Success<typeof ownedCheckout>,
) =>
  Effect.gen(function* () {
    const { database, id, fs, cwd } = checkout ?? (yield* threadProject)
    const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

    const layer = threadExecutionLayer(
      database,
      () => provider.layer,
      checkout?.catalog,
      checkout?.directory,
      undefined,
      undefined,
      undefined,
      undefined,
      checkout?.recovery,
      coordination,
    )

    const execution = Context.get(
      yield* Layer.build(layer.pipe(Layer.provide(BunServices.layer))),
      ThreadExecution,
    )

    const { submitAgent, agentBusy, resumeAgent, cancelAgent, resumeAcceptedAgent } = execution

    if (!submitAgent || !agentBusy || !cancelAgent || !resumeAgent || !resumeAcceptedAgent) {
      return yield* Effect.die('Agent delivery unavailable')
    }

    const released = pollUntil(
      Effect.sync(() => agentBusy(id)),
      (busy) => !busy,
    )

    const authorize = Effect.gen(function* () {
      const lock = yield* withThreadLock(database, id, Effect.void).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.result,
      )

      expect(lock).toMatchObject({ _tag: 'Failure', failure: { reason: 'Busy' } })
    })

    return {
      id,
      execution,
      cwd,
      fs,
      submitAgent,
      released,
      authorize,
      events: store.read(id),
      append: (events: ReadonlyArray<ThreadEventData>) => store.appendBatch(id, events),
      submit: (permission: Effect.Effect<void, WorkspaceError> = Effect.void) =>
        submitAgent(id, inputId, text, origin, permission),
      cancel: (target = inputId, requester?: AgentRequester) => cancelAgent(id, target, requester),
      resume: resumeAgent(id),
      recover: (permission: Effect.Effect<void, WorkspaceError> = authorize) =>
        resumeAcceptedAgent(id, inputId, permission),
    }
  })
