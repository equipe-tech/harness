import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { Effect, Stream } from 'effect'

export const singleResponseText = Effect.fnUntraced(function* <E>(
  events: Stream.Stream<ProviderEvent, E>,
  responseLimit: number,
) {
  let output: string | undefined
  let streamed = 0
  let complete = false

  yield* Stream.runForEachWhile(events, (event) =>
    Effect.sync(() => {
      switch (event._tag) {
        case 'TextDelta':
          streamed += event.text.length

          return streamed <= responseLimit
        case 'ItemClosed':
          if (event.item._tag === 'AssistantText') {
            if (output !== undefined || event.item.text.length > responseLimit) {
              return false
            }

            output = event.item.text
          }

          return event.item._tag !== 'ToolCall'
        case 'ResponseEnded':
          complete = event.stopReason === 'Stop' && !event.unfinished

          return false
        default:
          return true
      }
    }),
  )

  if (!complete || output === undefined) {
    return null
  }

  return output
})
