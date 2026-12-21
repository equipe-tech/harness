import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, PubSub, Scope, Stream } from 'effect'

export type TextDelta = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly text: string
}

const openChannel = Effect.acquireRelease(PubSub.sliding<TextDelta>(256), PubSub.shutdown)

export const makeTextDeltas = Effect.gen(function* () {
  const scope = yield* Effect.scope
  let channel: PubSub.PubSub<TextDelta> | undefined

  const listen = yield* openChannel.pipe(
    Scope.provide(scope),
    Effect.map((current) => {
      channel = current

      return Stream.fromPubSub(current)
    }),
    Effect.cached,
  )

  return {
    stream: Stream.unwrap(listen),
    publish: ({ threadId, runId, responseId }: Omit<TextDelta, 'text'>, text: string) =>
      channel ? PubSub.publish(channel, { threadId, runId, responseId, text }) : Effect.void,
  }
})
