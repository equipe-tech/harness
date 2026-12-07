import type { ModelCapability, ThinkingLevel } from '@harness/agent-loop/model-provider'

const adaptive: ReadonlyArray<ThinkingLevel> = ['low', 'medium', 'high', 'xhigh', 'max']
const claudeImageRequestByteLimit = 10 * 1024 * 1024

const model = (id: string, name: string, contextWindow = 1_000_000): ModelCapability => ({
  id,
  name,
  provider: 'Claude',
  thinkingLevels: adaptive,
  speeds: ['standard'],
  imageInput: true,
  imageRequestByteLimit: claudeImageRequestByteLimit,
  contextWindow,
})

export const claudeModels = [
  model('claude-fable-5-2', 'Claude Fable 5.2'),
  model('claude-opus-5-5', 'Claude Opus 5.5'),
  model('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
  model('claude-haiku-5-5', 'Claude Haiku 5.5', 200_000),
]
