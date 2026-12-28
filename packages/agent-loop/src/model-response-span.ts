import { modelResponseSpan } from '@harness/contracts/server-trace'
import { Clock, Effect } from 'effect'

import type { ModelCapability, ModelRequest, ProviderEvent } from './model-provider.ts'

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

const endAttributes = (ended: ResponseEnded | undefined) =>
  ended === undefined
    ? { outcome: 'Unfinished' }
    : {
        outcome: 'Ended',
        stopReason: ended.stopReason,
        inputTokens: ended.usage.input,
        outputTokens: ended.usage.output,
        cacheReadTokens: ended.usage.cacheRead,
        cacheWriteTokens: ended.usage.cacheWrite,
        ...(ended.usage.cacheWriteOneHour !== undefined && {
          cacheWriteOneHourTokens: ended.usage.cacheWriteOneHour,
        }),
      }

export const traceModelResponse = <A, E, R>(
  models: ReadonlyArray<ModelCapability>,
  request: ModelRequest,
  consume: (observe: (event: ProviderEvent) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis
    let firstEventMs: number | undefined
    let ended: ResponseEnded | undefined

    const observe = (event: ProviderEvent) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        firstEventMs ??= now - startedAt

        if (event._tag === 'ResponseEnded') {
          ended = event
        }
      })

    return yield* consume(observe).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          Effect.annotateCurrentSpan({
            ...endAttributes(ended),
            ...(firstEventMs !== undefined && { firstEventMs }),
          }),
        ),
      ),
    )
  }).pipe(
    Effect.withSpan(
      modelResponseSpan,
      {
        attributes: {
          provider: models.find(({ id }) => id === request.model)?.provider ?? 'Unknown',
          model: request.model,
          threadId: request.threadId,
          runId: request.runId,
          ...(request.memory && {
            memoryCharacters: request.memory.characters,
            memoryPreferences: request.memory.preferences,
            memoryDecisions: request.memory.decisions,
          }),
        },
      },
      { captureStackTrace: false },
    ),
  )
