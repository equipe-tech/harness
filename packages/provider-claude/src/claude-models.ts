import { retiredModel } from '@harness/agent-loop/model-provider'
import type { ModelCapability, ThinkingLevel } from '@harness/agent-loop/model-provider'

const budget: ReadonlyArray<ThinkingLevel> = ['off', 'minimal', 'low', 'medium', 'high']
const adaptive: ReadonlyArray<ThinkingLevel> = ['low', 'medium', 'high', 'xhigh', 'max']
const optional: ReadonlyArray<ThinkingLevel> = ['off', ...adaptive]
const earlierAdaptive: ReadonlyArray<ThinkingLevel> = ['off', 'low', 'medium', 'high', 'max']
const claudeImageRequestByteLimit = 10 * 1024 * 1024
const claudeDocumentPageLimit = 100

const model = (
  id: string,
  name: string,
  thinkingLevels: ReadonlyArray<ThinkingLevel>,
  contextWindow = 1_000_000,
): ModelCapability => ({
  id,
  name,
  provider: 'Claude',
  thinkingLevels,
  speeds: ['standard'],
  ...(id === 'claude-sonnet-4-5-20250929'
    ? { imageInput: false }
    : {
        imageInput: true,
        imageRequestByteLimit: claudeImageRequestByteLimit,
        documentPageLimit: claudeDocumentPageLimit,
      }),
  contextWindow,
})

export const claudeModels = [
  model('claude-fable-5-2', 'Claude Fable 5.2', adaptive),
  model('claude-opus-5-6', 'Claude Opus 5.6', adaptive),
  model('claude-sonnet-5-6', 'Claude Sonnet 5.6', adaptive),
  model('claude-haiku-5-5', 'Claude Haiku 5.5', adaptive, 200_000),
  ...[
    model('default', 'Default', adaptive),
    model('opus', 'Opus (latest)', adaptive),
    model('fable', 'Fable (latest)', adaptive),
    model('sonnet', 'Sonnet (latest)', adaptive),
    model('haiku', 'Haiku (latest)', adaptive, 200_000),
    model('claude-opus-5-5', 'Claude Opus 5.5', adaptive),
    model('claude-sonnet-5-5', 'Claude Sonnet 5.5', adaptive),
    model('claude-fable-5-1', 'Claude Fable 5.1', adaptive),
    model('claude-haiku-4-5-20251001', 'Claude Haiku 4.5', budget, 200_000),
    model('claude-sonnet-5', 'Claude Sonnet 5', optional),
    model('claude-opus-5', 'Claude Opus 5', optional),
    model('claude-fable-5', 'Claude Fable 5', adaptive),
    model('claude-opus-4-8', 'Claude Opus 4.8', optional),
    model('claude-opus-4-7', 'Claude Opus 4.7', optional),
    model('claude-opus-4-6', 'Claude Opus 4.6', earlierAdaptive),
    model('claude-sonnet-4-6', 'Claude Sonnet 4.6', earlierAdaptive),
    model('claude-opus-4-5-20251101', 'Claude Opus 4.5', budget, 200_000),
    model('claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5', budget, 200_000),
  ].map(retiredModel),
]
