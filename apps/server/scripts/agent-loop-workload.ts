import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelCapability, ModelRequest } from '@harness/agent-loop/model-provider'
import { ToolCallId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Layer, Option, Stream } from 'effect'

import { responsesBodyEncoder } from '../../../packages/provider-codex/src/responses-body.ts'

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

export const turnPrompt = (turn: number, thread?: ModelRequest['threadId']) => {
  const prefix = thread === undefined ? '' : `Thread ${thread}. `

  return filler(
    `${prefix}Turn ${turn}: please read the settlement notes for batch ${turn} and summarize`,
    200,
  )
}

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
  readonly inputTokens: Array<number>
  readonly providerTimes: Array<number>
  readonly failures: Array<string>
}

type ScriptedModelHooks = {
  readonly request: (index: number, request: ModelRequest, turn: number) => void
  readonly failed: () => boolean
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

const toolCallId = (turn: number, call: number, calls: number) => {
  const id = `call_${String(turn).padStart(8, '0')}`

  return ToolCallId.make(calls === 1 ? id : `${id}_${String(call).padStart(5, '0')}`)
}

const toolCallResponse = (toolCallId: ToolCallId, input: number) =>
  Stream.make(
    {
      _tag: 'ItemClosed',
      item: {
        _tag: 'ToolCall',
        name: 'exec',
        toolCallId,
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

const emptyTurn = (turn: number): ModelTurn => ({
  turn,
  requests: 0,
  maxInputTokens: 0,
  providerMs: 0,
  toolResult: undefined,
  inputTokens: [],
  providerTimes: [],
  failures: [],
})

const previousResult = (request: ModelRequest, turn: ModelTurn, calls: number) => {
  if (turn.requests === 1) {
    return undefined
  }

  const call = turn.requests - 1
  const id = toolCallId(turn.turn, call, calls)

  const result = request.messages.findLast(
    (message) => message._tag === 'ToolResult' && message.toolCallId === id,
  )

  if (result === undefined || result._tag !== 'ToolResult') {
    return `call ${call}: request ${turn.requests} has no result for ${id}`
  }

  const text = outcomeText(result.outcome)

  turn.toolResult = text

  return text === execResult
    ? undefined
    : `call ${call}: tool result differs: ${JSON.stringify(text)}`
}

export const makeScriptedModel = (calls: number, hooks: ScriptedModelHooks) => {
  let current = emptyTurn(0)
  let digested = 0
  const digest = new Bun.CryptoHasher('sha256')
  const undigested: Array<string> = []

  const digestBodies = () => {
    for (const body of undigested) {
      digest.update(body)
    }

    digested += undigested.length

    undigested.length = 0
  }

  const encodeBody = Effect.runSync(responsesBodyEncoder)

  const stream = (request: ModelRequest) => {
    const turn = current

    turn.requests += 1

    hooks.request(turn.requests, request, turn.turn)

    const started = performance.now()

    const { json: body } = encodeBody(
      request,
      () => '',
      Option.getOrElse(request.account, () => 'workload'),
    )

    const input = Math.ceil(body.length / 4)
    const problem = previousResult(request, turn, calls)
    const spent = performance.now() - started

    undigested.push(body)

    turn.maxInputTokens = Math.max(turn.maxInputTokens, input)
    turn.providerMs += spent

    turn.inputTokens.push(input)

    turn.providerTimes.push(spent)

    if (problem !== undefined) {
      turn.failures.push(problem)
    }

    if (input > benchmarkModel.contextWindow) {
      turn.failures.push(`request ${turn.requests} estimated ${input} input tokens`)

      return Stream.fail(
        new ProviderError({
          reason: 'ContextOverflow',
          message: 'Your input exceeds the context window of this model.',
        }),
      )
    }

    if (turn.requests <= calls && turn.failures.length === 0 && !hooks.failed()) {
      return toolCallResponse(toolCallId(turn.turn, turn.requests, calls), input)
    }

    return answerResponse(input)
  }

  return {
    layer: Layer.succeed(ModelProvider, ModelProvider.of({ models: [benchmarkModel], stream })),
    start: (turn: number) => {
      digestBodies()

      current = emptyTurn(turn)

      return current
    },
    digest: () => {
      digestBodies()

      return {
        digested_requests: digested,
        request_digest: digest.copy().digest('hex').slice(0, 16),
      }
    },
  }
}
