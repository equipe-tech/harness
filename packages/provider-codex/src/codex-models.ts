import { retiredModel } from '@harness/agent-loop/model-provider'
import type { ModelCapability, ThinkingLevel } from '@harness/agent-loop/model-provider'

const efforts: ReadonlyArray<ThinkingLevel> = ['low', 'medium', 'high', 'xhigh', 'max']
const withOff: ReadonlyArray<ThinkingLevel> = ['off', ...efforts]
const codexImageRequestByteLimit = 10 * 1024 * 1024

const model = (
  id: string,
  name: string,
  thinkingLevels: ReadonlyArray<ThinkingLevel>,
  contextWindow = 272_000,
  speeds: ModelCapability['speeds'] = ['standard', 'fast'],
): ModelCapability => ({
  id,
  name,
  provider: 'Codex',
  thinkingLevels,
  speeds,
  imageInput: true,
  imageRequestByteLimit: codexImageRequestByteLimit,
  contextWindow,
})

export const codexModels = [
  model('gpt-6.2-sol', 'GPT-6.2 Sol', efforts, 500_000, ['standard', 'fast', 'ultrafast']),
  model('gpt-6.3-astra', 'GPT-6.3 Astra', efforts),
  model('gpt-6.1-terra', 'GPT-6.1 Terra', withOff, 500_000),
  model('gpt-6-luna', 'GPT-6 Luna', withOff),
  ...[
    model('gpt-6.2-astra', 'GPT-6.2 Astra', efforts),
    model('gpt-6.1-sol', 'GPT-6.1 Sol', efforts, 500_000),
    model('gpt-6-astra', 'GPT-6 Astra', efforts),
    model('gpt-6-sol', 'GPT-6 Sol', withOff),
    model('gpt-5.6-luna', 'GPT-5.6 Luna', withOff),
    model('gpt-5.6-sol', 'GPT-5.6 Sol', withOff),
    model('gpt-5.6-terra', 'GPT-5.6 Terra', withOff),
  ].map(retiredModel),
]
