import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import type { ToolCallId } from '@harness/contracts/ids'
import type { Schema } from 'effect'

import type { ClaudeAccount } from './claude-accounts.ts'

export type UserMessage = Extract<ModelMessage, { _tag: 'UserMessage' }>

export type ToolResult = Extract<ModelMessage, { _tag: 'ToolResult' }>

export type Checkpoint = { readonly length: number; readonly hash: string }

type Acknowledged = { readonly signature: string; readonly prefix: Checkpoint }

export type ClaudeSession =
  | { readonly _tag: 'Retired' }
  | (Acknowledged & { readonly _tag: 'Ready' })
  | (Acknowledged & {
      readonly _tag: 'AwaitingToolResults'
      readonly calls: ReadonlySet<ToolCallId>
    })

export type RequestPlan =
  | { readonly _tag: 'Fresh' }
  | {
      readonly _tag: 'Continue'
      readonly input:
        | { readonly _tag: 'User'; readonly messages: ReadonlyArray<UserMessage> }
        | { readonly _tag: 'ToolResults'; readonly results: ReadonlyArray<ToolResult> }
    }

const isArray = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value)

const sortKeys = (_key: string, value: Schema.Json): Schema.Json => {
  if (typeof value !== 'object' || value === null || isArray(value)) {
    return value
  }

  return Object.fromEntries(
    Object.entries(value).toSorted(([left], [right]) => (left < right ? -1 : Number(left > right))),
  )
}

const hash = (value: Schema.Json) =>
  new Bun.CryptoHasher('sha256').update(JSON.stringify(value, sortKeys)).digest('hex')

export const launchSignature = (
  { model, thinking, systemPrompt, tools }: ModelRequest,
  cwd: string,
  account: ClaudeAccount | undefined,
): string =>
  hash([model, thinking, systemPrompt, cwd, tools, account?.directory ?? null, account?.id ?? null])

export const checkpoint = (messages: ReadonlyArray<ModelMessage>): Checkpoint => ({
  length: messages.length,
  hash: hash(messages),
})

export const extendsCheckpoint = (
  messages: ReadonlyArray<ModelMessage>,
  { length, hash: prefix }: Checkpoint,
) => messages.length >= length && checkpoint(messages.slice(0, length)).hash === prefix

export const acknowledge = (
  request: ModelRequest,
  signature: string,
  items: ReadonlyArray<ResponseItem>,
  calls: ReadonlySet<ToolCallId>,
): ClaudeSession => {
  const history: ReadonlyArray<ModelMessage> = items.length
    ? [...request.messages, { _tag: 'ModelResponse', responseId: request.responseId, items }]
    : request.messages

  const prefix = checkpoint(history)

  return calls.size
    ? { _tag: 'AwaitingToolResults', signature, prefix, calls }
    : { _tag: 'Ready', signature, prefix }
}

const continuationInput = (
  messages: ReadonlyArray<ModelMessage>,
): ReadonlyArray<UserMessage> | undefined => {
  const input: Array<UserMessage> = []

  for (const message of messages) {
    if (message._tag === 'UserMessage') {
      input.push(message)
    } else if (message._tag === 'RunNote') {
      input.push({
        _tag: 'UserMessage',
        text: `RUN NOTE: ${message.text}`,
        attachments: [],
        mentions: [],
      })
    } else {
      return undefined
    }
  }

  return input.length ? input : undefined
}

export const planRequest = (
  session: ClaudeSession,
  request: ModelRequest,
  signature: string,
): RequestPlan => {
  const fresh: RequestPlan = { _tag: 'Fresh' }

  if (session._tag === 'Retired' || session.signature !== signature) {
    return fresh
  }

  if (!extendsCheckpoint(request.messages, session.prefix)) {
    return fresh
  }

  const delta = request.messages.slice(session.prefix.length)

  if (session._tag === 'AwaitingToolResults') {
    return matchToolResults(delta, session.calls)
  }

  const messages = continuationInput(delta)

  return messages ? { _tag: 'Continue', input: { _tag: 'User', messages } } : fresh
}

const matchToolResults = (
  delta: ReadonlyArray<ModelMessage>,
  calls: ReadonlySet<ToolCallId>,
): RequestPlan => {
  if (delta.length !== calls.size || !delta.every((message) => message._tag === 'ToolResult')) {
    return { _tag: 'Fresh' }
  }

  const ids = new Set(delta.map(({ toolCallId }) => toolCallId))
  const matches = ids.size === calls.size && [...ids].every((id) => calls.has(id))

  return matches
    ? { _tag: 'Continue', input: { _tag: 'ToolResults', results: delta } }
    : { _tag: 'Fresh' }
}
