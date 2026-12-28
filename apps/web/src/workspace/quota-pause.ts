import type { ProviderName } from '@harness/contracts/provider-account'
import type { NewChat, ThreadDetail } from '@harness/contracts/workspace-rpc'

import { pickerModels } from '../settings/model-preferences.ts'
import type { ModelPreferences } from '../settings/model-preferences.ts'
import type { ConversationEntry } from './conversation-pages.ts'
import { chosenModel } from './model-settings.ts'
import { isWorker } from './thread-summary.ts'

export const usageLimitOwner: Record<ProviderName, string> = { Claude: 'Claude', Codex: 'ChatGPT' }

type PausedThread = Pick<ThreadDetail, 'quotaResume' | 'archivedAt' | 'coordinator' | 'sideChat'>

export const quotaPaused = (thread: PausedThread) =>
  thread.quotaResume !== undefined && thread.archivedAt === undefined && !isWorker(thread)

export const limitPause = (entry: ConversationEntry | undefined) =>
  entry?._tag === 'RunStopped' &&
  entry.cause === 'Paused' &&
  entry.reason === 'UsageLimitReached' &&
  entry.at !== undefined
    ? { ...entry, at: entry.at }
    : undefined

export const otherProviderModel = (
  choices: Pick<NewChat, 'models' | 'accounts' | 'thinking' | 'speed'>,
  preferences: ModelPreferences,
  thread: Pick<ThreadDetail, 'provider' | 'thinking' | 'speed'>,
) => {
  const connected = new Set(choices.accounts.map(({ provider }) => provider))

  const models = pickerModels(choices.models, preferences.picker).filter(
    ({ provider }) => provider !== thread.provider && connected.has(provider),
  )

  const [first] = models

  if (first === undefined) {
    return
  }

  const preferred = models.some(({ id }) => id === preferences.default?.model)
    ? preferences.default
    : null

  const defaults = preferred ?? {
    model: first.id,
    thinking: choices.thinking,
    speed: choices.speed,
  }

  const chosen = chosenModel(models, defaults, {
    model: defaults.model,
    thinking: thread.thinking,
    speed: thread.speed,
  })

  return (
    chosen.choice && {
      model: chosen.model,
      thinking: chosen.thinking,
      speed: chosen.speed,
      name: chosen.choice.name,
    }
  )
}
