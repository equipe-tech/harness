import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  stop,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { accepted, deliveryFixture, queued } from './agent-delivery.fixture.ts'
import { ownedCheckout } from './checkout-recovery.fixture.ts'
import { git } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'

const denied = new WorkspaceError({ reason: 'Unauthorized' })

test('restores the owned checkout for a new agent input but not a receipt replay', async () => {
  const provider = scriptedProvider([stop])

  await run(
    Effect.gen(function* () {
      const checkout = yield* ownedCheckout
      const { project, cwd, fs } = checkout
      const { submit, authorize, released } = yield* deliveryFixture(provider, undefined, checkout)
      const remove = git(project, ['worktree', 'remove', cwd])

      yield* remove

      yield* submit(authorize)

      yield* released

      expect(yield* git(cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/fix/answer')

      yield* remove

      yield* submit(authorize)

      yield* released

      expect(yield* fs.exists(cwd)).toBe(false)
      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test('restores the owned checkout to recover an accepted agent run only once', async () => {
  const provider = scriptedProvider([stop])

  await run(
    Effect.gen(function* () {
      const checkout = yield* ownedCheckout
      const { project, cwd, fs } = checkout
      const { append, recover, released } = yield* deliveryFixture(provider, undefined, checkout)
      const remove = git(project, ['worktree', 'remove', cwd])

      yield* append([queued, accepted])

      yield* remove

      yield* recover()

      yield* released

      expect(yield* git(cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/fix/answer')
      expect(provider.requestAt(0).runId).toBe(accepted.runId)

      yield* remove

      yield* recover()

      yield* released

      expect(yield* fs.exists(cwd)).toBe(false)
      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test('denied delivery and recovery leave a missing checkout untouched', async () => {
  const provider = scriptedProvider([])

  await run(
    Effect.gen(function* () {
      const checkout = yield* ownedCheckout
      const { project, cwd, fs } = checkout

      const { append, submit, recover, released } = yield* deliveryFixture(
        provider,
        undefined,
        checkout,
      )

      yield* git(project, ['worktree', 'remove', cwd])

      expect((yield* Effect.flip(submit(denied))).reason).toBe('Unauthorized')

      yield* released

      yield* append([queued, accepted])

      expect((yield* Effect.flip(recover(denied))).reason).toBe('Unauthorized')

      yield* released

      expect(yield* fs.exists(cwd)).toBe(false)
      expect(provider.requests).toHaveLength(0)
    }),
  )
})

test('restores the checkout for a parked wait but not a stale wake', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('wait_thread', 'wait', { request: queued.inputId }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  let outcome = 'pending'

  await run(
    Effect.gen(function* () {
      const checkout = yield* ownedCheckout
      const { project, cwd, fs, id } = checkout
      const remove = git(project, ['worktree', 'remove', cwd])

      const { execution, resume, released } = yield* deliveryFixture(
        provider,
        {
          allowed: () => Effect.succeed(true),
          execute: () => Effect.succeed(outcome),
        },
        checkout,
      )

      yield* execution.submit({ id, inputId: InputId.make('human'), text: 'Wait for review.' })

      yield* released

      yield* remove

      outcome = 'Ready'

      yield* resume

      yield* released

      expect(yield* git(cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/fix/answer')
      expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)

      expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
        _tag: 'ToolResult',
        outcome: { _tag: 'Completed', content: 'Ready' },
      })

      yield* remove

      yield* resume

      yield* released

      expect(yield* fs.exists(cwd)).toBe(false)
      expect(provider.requests).toHaveLength(2)
    }),
  )
})
