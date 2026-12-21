import { Function } from 'effect'

import type { ModelRequest } from './model-provider.ts'

const toolCharacters = Function.memoize(
  (tools: ModelRequest['tools']) => JSON.stringify(tools).length,
)

export const promptCharacters = ({
  systemPrompt,
  tools,
  memory,
}: Pick<ModelRequest, 'systemPrompt' | 'tools' | 'memory'>) =>
  systemPrompt.length + toolCharacters(tools) + (memory?.characters ?? 0)
