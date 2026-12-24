import type { ModelRequest, RequestImages } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { Effect, Function } from 'effect'

import { developerInput, messageInput, requestSections, toolInput } from './responses-request.ts'

type ResponsesBody = { readonly key: string; readonly json: string }

type EncodeResponsesBody = (
  request: ModelRequest,
  images: RequestImages,
  account: string,
) => ResponsesBody

type Messages = ReadonlyArray<ModelMessage>

type Scope = {
  readonly threadId: ModelRequest['threadId']
  readonly account: string
  readonly model: string
}

type Segment = Scope & { readonly json: string }

type Segments = WeakMap<ModelMessage, Segment>

type Settled = Segment & {
  readonly messages: Messages
  readonly start: number
  readonly end: number
}

const recentLimit = 32
const unsettled = 8

const sameScope = (left: Scope, right: Scope) =>
  left.threadId === right.threadId && left.account === right.account && left.model === right.model

const reusable = (message: ModelMessage) =>
  message._tag === 'RunNote'
    ? !message.memory
    : !('attachments' in message && message.attachments?.length)

const list = (segments: ReadonlyArray<string>) => segments.filter(Boolean).join(',')

const joined = (json: string, next: string) => (json && next ? `${json},${next}` : json || next)

const toolJson = Function.memoize((tool: ModelRequest['tools'][number]) =>
  JSON.stringify(toolInput(tool)),
)

const makeMessageJson = (scope: Scope, images: RequestImages, segments: Segments) => {
  const encode = (message: ModelMessage) =>
    messageInput(message, scope.model, images)
      .map((item) => JSON.stringify(item))
      .join(',')

  return (message: ModelMessage) => {
    if (!reusable(message)) {
      return encode(message)
    }

    const cached = segments.get(message)

    if (cached && sameScope(cached, scope)) {
      return cached.json
    }

    const json = encode(message)

    segments.set(message, { ...scope, json })

    return json
  }
}

type MessageJson = ReturnType<typeof makeMessageJson>

const located = (settled: Settled, messages: Messages, last: number): Settled | undefined => {
  const offset = last + 1 - settled.end
  const start = settled.start + offset

  for (let index = last; index >= start; index -= 1) {
    if (settled.messages[index - offset] !== messages[index]) {
      return undefined
    }
  }

  return { ...settled, messages, start, end: last + 1 }
}

const nextSettled = (
  messages: Messages,
  scope: Scope,
  known: Settled | undefined,
  messageJson: MessageJson,
): Settled | undefined => {
  const from = known?.end ?? 0
  const end = messages.length - unsettled

  if (messages.length - from <= recentLimit) {
    return known
  }

  const added = messages.slice(from, end)
  const separator = added.findLastIndex((message) => !reusable(message))
  const segments = added.slice(separator + 1).map(messageJson)

  if (separator < 0) {
    const json = list(known ? [known.json, ...segments] : segments)

    return { ...scope, messages, start: known?.start ?? 0, end, json }
  }

  return known && segments.length <= known.end - known.start
    ? known
    : { ...scope, messages, start: end - segments.length, end, json: list(segments) }
}

const makeSettled = (segments: Segments) => {
  const settled = new WeakMap<ModelMessage, Settled>()

  const find = (messages: Messages, scope: Scope) => {
    for (let last = messages.length - 1; last >= 0; last -= 1) {
      const message = messages[last]
      const known = message && settled.get(message)

      if (!known) {
        continue
      }

      const usable = sameScope(known, scope) ? located(known, messages, last) : undefined

      if (usable) {
        return usable
      }

      settled.delete(message)
    }

    return undefined
  }

  return (messages: Messages, scope: Scope, messageJson: MessageJson) => {
    const known = find(messages, scope)
    const next = nextSettled(messages, scope, known, messageJson)
    const last = next && messages[next.end - 1]

    if (!last || next === known) {
      return known
    }

    const replaced = known && messages[known.end - 1]

    if (replaced) {
      settled.delete(replaced)
    }

    settled.set(last, next)

    for (const message of messages.slice(next.start, next.end)) {
      segments.delete(message)
    }

    return next
  }
}

const makeEncoder = (): EncodeResponsesBody => {
  const segments: Segments = new WeakMap()
  const settle = makeSettled(segments)

  return (request, images, account) => {
    const { threadId, model, messages, systemPrompt, tools } = request
    const scope = { threadId, account, model }
    const messageJson = makeMessageJson(scope, images, segments)
    const settled = settle(messages, scope, messageJson)

    const input = [
      JSON.stringify(developerInput(systemPrompt)),
      list(messages.slice(0, settled?.start ?? 0).map(messageJson)),
      settled?.json ?? '',
      list(messages.slice(settled?.end ?? 0).map(messageJson)),
    ].reduce(joined)

    const { key, beforeInput, afterTools } = requestSections(request)
    const before = JSON.stringify(beforeInput).slice(0, -1)
    const after = JSON.stringify(afterTools).slice(1)

    return {
      key,
      json: `${before},"input":[${input}],"tools":[${tools.map(toolJson).join(',')}],${after}`,
    }
  }
}

export const responsesBodyEncoder = Effect.sync(makeEncoder)
