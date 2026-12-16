import { Function } from 'effect'

import type { ModelRequest } from './model-provider.ts'

const toolCharacters = Function.memoize(
  (tools: ModelRequest['tools']) => JSON.stringify(tools).length,
)

export const promptCharacters = ({
  systemPrompt,
  tools,
}: Pick<ModelRequest, 'systemPrompt' | 'tools'>) => systemPrompt.length + toolCharacters(tools)
