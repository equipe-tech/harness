import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelSettings } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { Data, Effect, Option, Schema } from 'effect'

export const ThreadSettings = Schema.Struct({
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
  toolMode: Schema.Literals(['code', 'direct']),
})

export type ThreadSettings = typeof ThreadSettings.Type

type ModelSelection = Omit<ThreadSettings, 'toolMode'>

class InvalidModelSelection extends Data.TaggedError('InvalidModelSelection')<{
  readonly field: keyof ModelSelection
  readonly value: string
  readonly choices: ReadonlyArray<string>
}> {}

export const resolveModelSettings = Effect.fnUntraced(function* (selection: ModelSelection) {
  const { models } = yield* ModelProvider
  const model = models.find(({ id }) => id === selection.model)

  if (!model) {
    return yield* new InvalidModelSelection({
      field: 'model',
      value: selection.model,
      choices: models.map(({ id }) => id),
    })
  }

  const thinking = model.thinkingLevels.find((level) => level === selection.thinking)

  if (!thinking) {
    return yield* new InvalidModelSelection({
      field: 'thinking',
      value: selection.thinking,
      choices: model.thinkingLevels,
    })
  }

  const speed = model.speeds.find((value) => value === selection.speed)

  if (!speed) {
    return yield* new InvalidModelSelection({
      field: 'speed',
      value: selection.speed,
      choices: model.speeds,
    })
  }

  return { model: model.id, thinking, speed }
})

export class ThreadSettingsOpenRun extends Data.TaggedError('ThreadSettingsOpenRun')<{
  readonly threadId: ThreadId
}> {}

export const ensureThreadSettingsEditable = Effect.fnUntraced(function* (threadId: ThreadId) {
  const store = yield* ThreadStore

  if (Option.isSome(activeRun(yield* store.read(threadId)))) {
    return yield* new ThreadSettingsOpenRun({ threadId })
  }
})

export type NewThreadSettings = Omit<typeof ModelSettings.Service, 'systemPrompt' | 'toolMode'> &
  Pick<ThreadSettings, 'toolMode'>

export const newThreadDefaults: NewThreadSettings = {
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  toolMode: 'code',
}
