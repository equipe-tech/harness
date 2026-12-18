import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelCapability, ModelRequest } from '@harness/agent-loop/model-provider'
import { ToolCallId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Layer, Stream } from 'effect'

import { responsesRequest } from '../../../packages/provider-codex/src/responses-request.ts'

const words = [
  'ledger',
  'settlement',
  'payout',
  'invoice',
  'batch',
  'transfer',
  'account',
  'routing',
  'currency',
  'balance',
  'receipt',
  'merchant',
  'network',
  'fee',
  'window',
  'report',
]

const filler = (seed: string, length: number) => {
  let text = seed
  let at = seed.length % words.length

  while (text.length < length) {
    text += ` ${words[at]}`

    at = (at * 31 + 7) % words.length
  }

  return text.slice(0, length)
}

export const settlementNotesPath = 'docs/settlement-notes.txt'

export const settlementNotes = filler('Settlement notes v1.', 1200)

export const execCode = `text(await tools.read({ path: "${settlementNotesPath}" }))`

export const execResult = `Script completed.\n${settlementNotes}`

const answer = filler('Summary: the batch settled on time.', 300)

export const turnPrompt = (turn: number) =>
  filler(`Turn ${turn}: please read the settlement notes for batch ${turn} and summarize`, 200)

export const benchmarkModel: ModelCapability = {
  id: 'workload-w',
  name: 'Workload W',
  provider: 'Codex',
  thinkingLevels: ['low'],
  speeds: ['standard'],
  imageInput: false,
  contextWindow: 200_000,
}

export type ModelTurn = {
  readonly turn: number
  requests: number
  maxInputTokens: number
  providerMs: number
  toolResult: string | undefined
  readonly failures: Array<string>
}

const outcomeText = (outcome: ToolOutcome) => {
  if (outcome._tag === 'Completed') {
    return typeof outcome.content === 'string' ? outcome.content : JSON.stringify(outcome.content)
  }

  return `${outcome._tag}: ${outcome._tag === 'Failed' ? outcome.message : ''}`
}

const usage = (input: number, output: string) => ({
  input,
  output: Math.ceil(output.length / 4),
  cacheRead: 0,
  cacheWrite: 0,
})

const toolCallResponse = (turn: number, input: number) =>
  Stream.make(
    {
      _tag: 'ItemClosed',
      item: {
        _tag: 'ToolCall',
        name: 'exec',
        toolCallId: ToolCallId.make(`call_${String(turn).padStart(8, '0')}`),
        arguments: { code: execCode },
        format: 'freeform',
      },
    } as const,
    {
      _tag: 'ResponseEnded',
      stopReason: 'ToolUse',
      unfinished: false,
      usage: usage(input, execCode),
    } as const,
  )

const answerResponse = (input: number) =>
  Stream.make(
    { _tag: 'TextDelta', text: answer } as const,
    { _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: answer } } as const,
    {
      _tag: 'ResponseEnded',
      stopReason: 'Stop',
      unfinished: false,
      usage: usage(input, answer),
    } as const,
  )

const estimatedInputTokens = (request: ModelRequest) =>
  Math.ceil(JSON.stringify(responsesRequest(request, () => '').body).length / 4)

export const makeScriptedModel = (mark: (name: string) => void) => {
  let current: ModelTurn = {
    turn: 0,
    requests: 0,
    maxInputTokens: 0,
    providerMs: 0,
    toolResult: undefined,
    failures: [],
  }

  const stream = (request: ModelRequest) => {
    const turn = current
    const started = performance.now()

    turn.requests += 1

    mark(`request_${turn.requests}`)

    const input = estimatedInputTokens(request)
    const lastUser = request.messages.findLastIndex(({ _tag }) => _tag === 'UserMessage')

    const result = request.messages
      .slice(lastUser + 1)
      .find((message) => message._tag === 'ToolResult')

    turn.maxInputTokens = Math.max(turn.maxInputTokens, input)
    turn.providerMs += performance.now() - started

    if (input > benchmarkModel.contextWindow) {
      turn.failures.push(`request ${turn.requests} estimated ${input} input tokens`)

      return Stream.fail(
        new ProviderError({
          reason: 'ContextOverflow',
          message: 'Your input exceeds the context window of this model.',
        }),
      )
    }

    if (result === undefined || result._tag !== 'ToolResult') {
      return toolCallResponse(turn.turn, input)
    }

    turn.toolResult = outcomeText(result.outcome)

    return answerResponse(input)
  }

  return {
    layer: Layer.succeed(ModelProvider, ModelProvider.of({ models: [benchmarkModel], stream })),
    start: (turn: number) => {
      current = {
        turn,
        requests: 0,
        maxInputTokens: 0,
        providerMs: 0,
        toolResult: undefined,
        failures: [],
      }

      return current
    },
  }
}
