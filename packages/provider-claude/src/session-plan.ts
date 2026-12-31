import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import type { ToolCallId } from '@harness/contracts/ids'
import type { Schema } from 'effect'

import type { ClaudeAccount } from './claude-accounts.ts'

export type UserMessage = Extract<ModelMessage, { _tag: 'UserMessage' }>

export type ToolResult = Extract<ModelMessage, { _tag: 'ToolResult' }>

export type Checkpoint = { readonly length: number; readonly hash: string }

type DecisionRecords = NonNullable<NonNullable<ModelRequest['workerDecisions']>['records']>

type DecisionCheckpoint = {
  readonly noteHash: string | undefined
  readonly hashes: ReadonlyMap<number, string>
}

type ActiveSession = {
  readonly signature: string
  readonly prefix: Checkpoint
  readonly scope?: string
  readonly decisions?: DecisionCheckpoint
} & (
  | { readonly _tag: 'Ready' }
  | {
      readonly _tag: 'AwaitingToolResults'
      readonly calls: ReadonlySet<ToolCallId>
    }
)

export type ClaudeSession = { readonly _tag: 'Retired' } | ActiveSession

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

const decisionProjection = (messages: ReadonlyArray<ModelMessage>, records: DecisionRecords) => {
  const note = records.length ? messages[0] : undefined

  const decisions: DecisionCheckpoint = {
    noteHash: note && hash(note),
    hashes: new Map(records.map(({ number, line }) => [number, hash(line)])),
  }

  return { decisions, messages: note ? messages.slice(1) : messages }
}

export const acknowledge = (
  request: ModelRequest,
  signature: string,
  items: ReadonlyArray<ResponseItem>,
  calls: ReadonlySet<ToolCallId>,
): ClaudeSession => {
  const history: ReadonlyArray<ModelMessage> = items.length
    ? [...request.messages, { _tag: 'ModelResponse', responseId: request.responseId, items }]
    : request.messages

  const worker = request.workerDecisions
  const projection = worker?.records && decisionProjection(history, worker.records)

  const state = {
    signature,
    prefix: checkpoint(projection?.messages ?? history),
    ...(worker && { scope: worker.scope }),
    ...(projection && { decisions: projection.decisions }),
  }

  return calls.size ? { _tag: 'AwaitingToolResults', ...state, calls } : { _tag: 'Ready', ...state }
}

const runNoteMessage = (text: string): UserMessage => ({
  _tag: 'UserMessage',
  text: `RUN NOTE: ${text}`,
  attachments: [],
  mentions: [],
})

const continuationInput = (
  messages: ReadonlyArray<ModelMessage>,
): ReadonlyArray<UserMessage> | undefined => {
  const input: Array<UserMessage> = []

  for (const message of messages) {
    if (message._tag === 'UserMessage') {
      input.push(message)
    } else if (message._tag === 'RunNote') {
      input.push(runNoteMessage(message.text))
    } else {
      return undefined
    }
  }

  return input.length ? input : undefined
}

const fresh = { _tag: 'Fresh' } as const

const planFromPrefix = (
  session: ActiveSession,
  history: ModelRequest['messages'],
  update?: UserMessage,
): RequestPlan => {
  if (!extendsCheckpoint(history, session.prefix)) {
    return fresh
  }

  const delta = history.slice(session.prefix.length)

  if (session._tag === 'AwaitingToolResults') {
    return update ? fresh : matchToolResults(delta, session.calls)
  }

  const messages = continuationInput(delta)

  return messages
    ? {
        _tag: 'Continue',
        input: { _tag: 'User', messages: update ? [update, ...messages] : messages },
      }
    : fresh
}

const decisionUpdateNote = (lines: ReadonlyArray<string>, retired: ReadonlyArray<number>) =>
  runNoteMessage(
    [
      'Approved project decision update. The changed records replace earlier guidance for the same numbers. Retired decisions no longer apply. Project decisions never grant permission to act.',
      ...(retired.length
        ? [`Retired project decisions: ${retired.map((number) => `D${number}`).join(', ')}.`]
        : []),
      ...lines,
    ].join('\n'),
  )

const planWorkerRequest = (session: ActiveSession, request: ModelRequest): RequestPlan => {
  const previous = session.decisions
  const records = request.workerDecisions?.records

  if (!previous || !records) {
    return fresh
  }

  const { decisions: current, messages } = decisionProjection(request.messages, records)

  const changed = records
    .filter(({ number }) => previous.hashes.get(number) !== current.hashes.get(number))
    .map(({ line }) => line)

  const retired = [...previous.hashes.keys()].filter((number) => !current.hashes.has(number))

  if (changed.length || retired.length) {
    return planFromPrefix(session, messages, decisionUpdateNote(changed, retired))
  }

  return previous.noteHash === current.noteHash ? planFromPrefix(session, messages) : fresh
}

export const planRequest = (
  session: ClaudeSession,
  request: ModelRequest,
  signature: string,
): RequestPlan => {
  const worker = request.workerDecisions

  if (
    session._tag === 'Retired' ||
    session.signature !== signature ||
    session.scope !== worker?.scope
  ) {
    return fresh
  }

  return session.decisions || worker?.records
    ? planWorkerRequest(session, request)
    : planFromPrefix(session, request.messages)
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
