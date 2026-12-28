import { noticeLimits, SendNotice, sendNoticeName } from '@harness/agent-loop/coordination-tools'
import { quotedText } from '@harness/agent-loop/quoted-text'
import { unreadLimit } from '@harness/agent-loop/thread-notices'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { NoticeId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { RecipientState } from '@harness/thread-runtime/coordination'
import { Effect, Schema } from 'effect'

import type { NoticeDelivery } from './agent-delivery.ts'
import { jsonDigest } from './json-digest.ts'
import type { Policy } from './request-intent.ts'

type Status = 'queued' | 'full' | 'failed' | Exclude<RecipientState, 'open'>

const attempts = 6
const retryDelay = '250 millis'

const reasons: Record<Exclude<Status, 'queued'>, string> = {
  archived: 'The thread is archived. Nothing was saved.',
  unavailable:
    'Not a thread that you can notify. Use another thread of this project from tools.threads. Nothing was saved.',
  full: `The thread has not read its last ${unreadLimit} notices. Nothing was saved. Send no more until it has read them. If this notice matters now, name the thread in your answer.`,
  failed: 'Harness could not save the notice. Send it again to this thread only.',
}

const noticeId = ({ threadId, runId, toolCallId }: ToolCallIdentity, target: ThreadId) =>
  NoticeId.make('notice:' + jsonDigest([threadId, runId, toolCallId, target]))

const earlierCalls = (
  events: ReadonlyArray<ThreadEvent>,
  { runId, toolCallId }: ToolCallIdentity,
) => {
  const calls = events.flatMap((event) =>
    event._tag === 'ItemCompleted' &&
    event.runId === runId &&
    event.item._tag === 'ToolCall' &&
    event.item.name === sendNoticeName
      ? [event.item.toolCallId]
      : [],
  )

  const own = calls.indexOf(toolCallId)

  return own === -1 ? calls.length : own
}

const refusal = ({ threads, text }: typeof SendNotice.Type, earlier: number) => {
  if (earlier >= noticeLimits.calls) {
    return `This run already used its ${noticeLimits.calls} notice calls. Name the threads that still need the notice in your answer.`
  }

  if (threads.length === 0 || threads.length > noticeLimits.threads) {
    return `Pass 1 to ${noticeLimits.threads} threads. Split a longer list over several calls.`
  }

  if (!/\S/u.test(text) || quotedText(text).length - 2 > noticeLimits.characters) {
    return `Pass a text of 1 to ${noticeLimits.characters} characters. A line break or a quotation mark counts as two. Keep what the threads must do now, and name a file for the details.`
  }

  return undefined
}

const report = (results: ReadonlyMap<ThreadId, Status>) =>
  JSON.stringify({
    threads: Array.from(results, ([thread, status]) => ({
      thread,
      status,
      ...(status !== 'queued' && { reason: reasons[status] }),
    })),
    note: 'Queued means saved, not read. A working thread reads it at its next step, any other thread when its next run starts or continues. No answer arrives. If this is a hold, tell the same threads when they can resume.',
  })

export const makeNoticeSender = (
  store: ThreadStore['Service'],
  policy: Pick<Policy, 'recipient'>,
  { queueNotice }: NoticeDelivery,
) => {
  const deliver = (identity: ToolCallIdentity, target: ThreadId, text: string) =>
    Effect.gen(function* () {
      const { threadId: source } = identity
      const state = yield* policy.recipient(source, target)

      if (state !== 'open') {
        return state
      }

      const notice = { notice: noticeId(identity, target), source, text }
      const receipt = yield* queueNotice(target, notice, { coordination: { source, target } })

      if (receipt === 'full') {
        return receipt
      }

      if (receipt !== 'refused') {
        return 'queued'
      }

      const current = yield* policy.recipient(source, target)

      return current === 'open' ? 'failed' : current
    }).pipe(
      Effect.catch(({ reason }) =>
        Effect.succeed<Status>(
          reason === 'NotFound' || reason === 'Unauthorized' ? 'unavailable' : 'failed',
        ),
      ),
    )

  return Effect.fnUntraced(function* (identity: ToolCallIdentity, args: Schema.Json) {
    const input = yield* Schema.decodeUnknownEffect(SendNotice)(args)
    const refused = refusal(input, earlierCalls(yield* store.read(identity.threadId), identity))

    if (refused) {
      return yield* new ToolFailure({ message: refused })
    }

    const results = new Map<ThreadId, Status>()
    let pending = [...new Set(input.threads)]

    for (let attempt = 1; pending.length > 0; attempt += 1) {
      for (const target of pending) {
        results.set(target, yield* deliver(identity, target, input.text))
      }

      pending = pending.filter((target) => results.get(target) === 'failed')

      if (attempt === attempts) {
        break
      }

      if (pending.length > 0) {
        yield* Effect.sleep(retryDelay)
      }
    }

    return report(results)
  })
}
