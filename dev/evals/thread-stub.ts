import { Effect, Layer, Schema } from 'effect'

import { MessageThread, ThreadStatus } from '../../packages/agent-loop/src/coordination-tools.ts'
import { ThreadCoordination } from '../../packages/agent-loop/src/thread-coordination.ts'
import { ToolFailure } from '../../packages/agent-loop/src/tool-registry.ts'
import type { EvalCase } from './eval-case.ts'

const refused = () => new ToolFailure({ message: 'Thread operation unavailable or not permitted.' })

const messageInput = Schema.decodeUnknownEffect(MessageThread)
const statusInput = Schema.decodeUnknownEffect(ThreadStatus)

export const threadStub = (threads: NonNullable<EvalCase['threads']>) => {
  const requests: Array<{ readonly request: string; readonly thread: string }> = []

  const receipt = (thread: string) => {
    const request = `request:${requests.length + 1}`

    requests.push({ request, thread })

    return JSON.stringify({ request, input: request, thread, status: 'queued' })
  }

  const sentTo = (thread: string) =>
    requests.flatMap((sent) =>
      sent.thread === thread ? [{ request: sent.request, status: 'running' }] : [],
    )

  const entries = () =>
    threads.map(({ id, title }) => ({
      id,
      title,
      status: sentTo(id).length > 0 ? 'Running' : 'Idle',
      lifecycle: 'Active',
    }))

  const answer = Effect.fnUntraced(function* (name: string, args: Schema.Json) {
    switch (name) {
      case 'threads':
        return JSON.stringify({ threads: entries() })
      case 'thread_status': {
        const wanted = new Set<string>((yield* statusInput(args)).threads)

        return JSON.stringify({
          threads: entries()
            .filter(({ id }) => wanted.has(id))
            .map((entry) => ({ ...entry, requests: sentTo(entry.id) })),
        })
      }
      case 'message_thread': {
        const { thread } = yield* messageInput(args)

        return threads.some(({ id }) => id === thread) ? receipt(thread) : yield* refused()
      }
      case 'start_thread':
        return receipt(crypto.randomUUID())
      case 'wait_thread':
        return 'pending'
      default:
        return yield* refused()
    }
  }, Effect.mapError(refused))

  return Layer.succeed(
    ThreadCoordination,
    ThreadCoordination.of({
      allowed: () => Effect.succeed('Requests'),
      execute: (_identity, name, args) => answer(name, args),
    }),
  )
}
