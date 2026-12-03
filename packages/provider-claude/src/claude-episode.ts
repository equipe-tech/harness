import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { Effect, Filter, Option, Stream } from 'effect'

import { processFailed } from './claude-process.ts'
import type { ClaudeProcess } from './claude-process.ts'
import { assistantLine, userLine } from './cli-protocol.ts'
import type { ApiEvent, CliMessage, CliResult, ControlRequest } from './cli-protocol.ts'
import type { ReplayFrame } from './history-import.ts'
import { endResponse, readUsage, reduceEvent, startResponse } from './response-reducer.ts'
import type { ResponseEnd } from './response-reducer.ts'
import type { ToolExchange } from './tool-exchange.ts'

const credits = new ProviderError({ reason: 'UsageCredits' })

const creditsRejected =
  /third-party apps now draw from your extra usage|out of extra usage|draws? from your usage credits/i

const resultError = (result: CliResult) => {
  const messages = [result.result, result.error, ...(result.errors ?? [])]

  if (messages.some((message) => typeof message === 'string' && creditsRejected.test(message))) {
    return credits
  }

  return result.is_error || result.subtype !== 'success' ? processFailed : undefined
}

export const importHistory = Effect.fnUntraced(function* (
  process: ClaudeProcess,
  exchange: ToolExchange,
  frames: ReadonlyArray<ReplayFrame>,
  model: string,
  allowUsageCredits: boolean,
) {
  for (const frame of frames.slice(0, -1)) {
    if (frame._tag === 'Assistant') {
      yield* process.write(assistantLine(model, frame.content))

      continue
    }

    yield* process.write(userLine(frame.content, true))

    if (
      !(yield* confirmImport(process, exchange, allowUsageCredits).pipe(
        Effect.timeoutOption('3 seconds'),
        Effect.map(Option.getOrElse(() => false)),
      ))
    ) {
      return false
    }
  }

  const last = frames.at(-1)

  if (last?._tag !== 'User') {
    return false
  }

  yield* process.write(userLine(last.content))

  return true
})

const confirmImport = Effect.fnUntraced(function* (
  process: ClaudeProcess,
  exchange: ToolExchange,
  allowUsageCredits: boolean,
) {
  while (true) {
    const message = yield* process.read

    switch (message.type) {
      case 'result': {
        const error = resultError(message)

        if (error === credits) {
          return yield* credits
        }

        return !error && !message.result
      }
      case 'rate_limit_event':
        if (message.rate_limit_info.isUsingOverage && !allowUsageCredits) {
          return yield* credits
        }

        break
      case 'stream_event':
        return false
      case 'control_request':
        yield* exchange.control(message)

        break
      default:
        break
    }
  }
})

export const streamEpisode = (
  process: ClaudeProcess,
  request: ModelRequest,
  exchange: ToolExchange,
  previous: ToolExchange | undefined,
  allowUsageCredits: boolean,
  park: (items: ReadonlyArray<ResponseItem>, held: ToolExchange | undefined) => void,
) => {
  let response = startResponse(request.model)
  let candidate: ResponseEnd | undefined
  let hasClaim = false
  let pending = previous
  const items: Array<ResponseItem> = []

  const finish = (event: ResponseEnd, held?: ToolExchange) => {
    park(items, held)

    return event
  }

  const closeItem = (item: ResponseItem) => {
    const closed = item._tag === 'ToolCall' ? exchange.register(item) : item

    if (!closed) {
      return Effect.fail(processFailed)
    }

    items.push(closed)

    return Effect.succeed({ _tag: 'ItemClosed', item: closed } satisfies ProviderEvent)
  }

  const translate = Effect.fnUntraced(function* (api: ApiEvent) {
    if (api.type === 'message_start' && pending) {
      if (!pending.allAnswered()) {
        return yield* processFailed
      }

      pending = undefined
    }

    const step = reduceEvent(response, api)

    response = step.state

    if (step.invalid) {
      return yield* processFailed
    }

    const { event } = step

    if (!event) {
      return undefined
    }

    if (event._tag === 'ItemClosed') {
      return yield* closeItem(event.item)
    }

    if (event._tag === 'TextDelta') {
      return event
    }

    candidate = event

    return undefined
  })

  const control = Effect.fnUntraced(function* (message: ControlRequest) {
    const claimed = yield* (pending ?? exchange).control(message)

    if (pending || !claimed) {
      return undefined
    }

    hasClaim = true

    return candidate ? finish(candidate, exchange) : undefined
  })

  const checkCredits = (
    info: Extract<CliMessage, { type: 'rate_limit_event' }>['rate_limit_info'],
  ) => {
    if (info.isUsingOverage && !allowUsageCredits) {
      return Effect.fail(credits)
    }

    return Effect.succeed(candidate && hasClaim ? finish(candidate, exchange) : undefined)
  }

  const complete = (result: CliResult) => {
    const error = resultError(result)

    if (error) {
      return Effect.fail(error)
    }

    if (exchange.ids().size || pending) {
      return Effect.fail(processFailed)
    }

    return Effect.succeed(finish(candidate ?? endResponse(response, readUsage(result.usage))))
  }

  const handle = (message: CliMessage): Effect.Effect<ProviderEvent | undefined, ProviderError> => {
    switch (message.type) {
      case 'stream_event':
        return translate(message.event)
      case 'control_request':
        return control(message)
      case 'rate_limit_event':
        return checkCredits(message.rate_limit_info)
      case 'result':
        return complete(message)
      default:
        return Effect.succeed(undefined)
    }
  }

  const read = process.read.pipe(
    Effect.timeout('2 minutes'),
    Effect.mapError(() => processFailed),
    Effect.flatMap(handle),
  )

  return Stream.fromEffectRepeat(read).pipe(
    Stream.filterMap(Filter.fromPredicateOption(Option.fromUndefinedOr)),
    Stream.takeUntil((event) => event._tag === 'ResponseEnded'),
  )
}
