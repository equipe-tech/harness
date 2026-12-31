import type { ModelProvider, ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import { Effect, Option, Schema, Stream } from 'effect'
import { Sse } from 'effect/encoding'

const record = Schema.Record(Schema.String, Schema.Json)
const eventJson = Schema.decodeUnknownOption(Schema.fromJsonString(record))
export const isRecord = Schema.is(record)

export const billingName = /credit|billing|rate.?limit|overage|charge/i

export const report = (section: string, data: Readonly<Record<string, Schema.Json>>) =>
  process.stdout.write(`${JSON.stringify({ section, ...data })}\n`)

interface ResponseChunkTiming {
  readonly sentAt: number
  readonly arrivedAt: number
}

export const observeResponses = (
  onHeaders: (response: Response, sse: boolean) => void,
  onEvent: (
    type: string,
    data: Readonly<Record<string, Schema.Json>>,
    timing: ResponseChunkTiming,
  ) => void,
  send = fetch,
  now = () => performance.now(),
) => {
  const observe = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const sentAt = now()

    const response = await send(input, init)

    const sse = new Headers(init?.headers).get('accept') === 'text/event-stream'
    const { status, headers, body } = response

    onHeaders(response, sse)

    if (!sse || !body || status !== 200) {
      return response
    }

    let arrivedAt = sentAt

    const parser = Sse.makeParser((event) => {
      if (event._tag !== 'Event') {
        return
      }

      const decoded = eventJson(event.data)

      if (Option.isSome(decoded) && typeof decoded.value.type === 'string') {
        const { type, ...data } = decoded.value

        onEvent(type, data, { sentAt, arrivedAt })
      }
    })

    const decoder = new TextDecoder()

    const stream = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          arrivedAt = now()

          parser.feed(decoder.decode(chunk, { stream: true }))

          controller.enqueue(chunk)
        },
      }),
    )

    return new Response(stream, { status, headers })
  }

  return Object.assign(observe, { preconnect: send.preconnect })
}

export const user = (text: string): ModelMessage => ({
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text,
})

export const inventory = (length: number) =>
  Array.from(
    { length },
    (_, index) => `Shelf ${index}: item ${17 * index + 11}, quantity ${29 * index + 5}.`,
  ).join('\n')

export const millis = (time: number) => Math.round(time * 100) / 100

export const requireValue = <A>(value: A | undefined, message: string) =>
  value === undefined ? Effect.fail(message) : Effect.succeed(value)

type Ended = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

export const collect = Effect.fnUntraced(function* (
  provider: typeof ModelProvider.Service,
  request: ModelRequest,
) {
  const start = performance.now()
  const items: Array<ResponseItem> = []
  const toolTimes: Array<number> = []
  let firstDelta: number | undefined
  let terminal: { event: Ended; at: number } | undefined
  let account = Option.none<string>()

  yield* provider.stream(request).pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        const now = performance.now()

        switch (event._tag) {
          case 'TextDelta':
            if (event.text) {
              firstDelta ??= now - start
            }

            break
          case 'ItemClosed':
            items.push(event.item)

            if (event.item._tag === 'ToolCall') {
              toolTimes.push(now)
            }

            break
          case 'AccountBound':
            account = Option.some(event.account)

            break
          case 'QuotaObserved':
            break
          case 'ResponseEnded':
            terminal = { event, at: now }

            break
        }
      }),
    ),
  )

  const end = yield* requireValue(terminal, 'The request did not finish.')

  return {
    account,
    end: end.event,
    toolToEndMs: toolTimes.map((time) => millis(end.at - time)),
    firstDelta,
    items,
  }
})

export const inputTokens = ({ usage }: Ended) => usage.input + usage.cacheWrite + usage.cacheRead

export const outputText = (items: ReadonlyArray<ResponseItem>) =>
  items.flatMap((item) => (item._tag === 'AssistantText' ? [item.text] : [])).join('')
