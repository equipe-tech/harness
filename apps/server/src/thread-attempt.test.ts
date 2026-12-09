import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'

import { joinAttempt } from './thread-attempt.ts'

test('joins an attempt in flight only when the ordered mentions also match', async () => {
  const attachmentId = AttachmentId.make('a'.repeat(64))
  const inputId = InputId.make('mentioned')

  const request = {
    id: ThreadId.make('thread'),
    inputId,
    text: 'screen.png and screen.png',
    attachmentIds: [attachmentId],
    mentions: [0, 15].map((start) => ({
      start,
      end: start + 10,
      target: { _tag: 'Image' as const, attachmentId },
    })),
  }

  const result = await Effect.gen(function* () {
    const accepted = yield* Deferred.make<InputId, WorkspaceError>()

    yield* Deferred.succeed(accepted, inputId)

    const current = {
      _tag: 'Input' as const,
      request,
      account: undefined,
      mentions: undefined,
      accepted,
    }

    return {
      same: yield* joinAttempt(current, { ...request }),
      reordered: yield* Effect.flip(
        joinAttempt(current, { ...request, mentions: request.mentions.toReversed() }),
      ),
      missing: yield* Effect.flip(joinAttempt(current, { ...request, mentions: [] })),
    }
  }).pipe(Effect.runPromise)

  expect(result.same).toBe(inputId)
  expect(result.reordered.reason).toBe('InvalidInput')
  expect(result.missing.reason).toBe('InvalidInput')
})

test('joins an attempt in flight that omitted mentions when the retry sends an empty list', async () => {
  const inputId = InputId.make('plain')
  const request = { id: ThreadId.make('thread'), inputId, text: 'Fix the login form' }

  const joined = await Effect.gen(function* () {
    const accepted = yield* Deferred.make<InputId, WorkspaceError>()

    yield* Deferred.succeed(accepted, inputId)

    const current = {
      _tag: 'Input' as const,
      request,
      account: undefined,
      mentions: undefined,
      accepted,
    }

    return yield* joinAttempt(current, { ...request, mentions: [] })
  }).pipe(Effect.runPromise)

  expect(joined).toBe(inputId)
})
