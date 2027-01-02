import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { Effect, Option, Stream } from 'effect'

import type { AccountReminder } from './account-reminder.ts'
import { writeForResponse } from './claude-process.ts'
import type { ClaudeProcess } from './claude-process.ts'
import { quotaEvents } from './claude-quota.ts'
import {
  assistantLine,
  accountEmailFrom,
  initializeLine,
  invalidResponse,
  resolvedModelFrom,
  userLine,
} from './cli-protocol.ts'
import type {
  ApiEvent,
  CliMessage,
  CliResult,
  ControlRequest,
  PromptCacheTtl,
} from './cli-protocol.ts'
import { isDocumentRejection } from './document-input.ts'
import { hasDifferentSigner, structuredHistory } from './history-import.ts'
import type { ToolAliases } from './mcp-inband.ts'
import { endResponse, readUsage, reduceEvent, startResponse } from './response-reducer.ts'
import type { ResponseEnd } from './response-reducer.ts'
import type { ToolExchange } from './tool-exchange.ts'

export const isCreditsRejectionText = (detail: unknown) =>
  typeof detail === 'string' &&
  /third-party apps now draw from your extra usage|out of extra usage|draws? from your usage credits/i.test(
    detail,
  )

export const isContextOverflowText = (detail: unknown) =>
  typeof detail === 'string' && /prompt is too long/i.test(detail)

const isSuccess = (result: CliResult) => !result.is_error && result.subtype === 'success'

const failureMessages = {
  ContextOverflow: 'Claude rejected the request because the prompt is too long.',
  ImageRejected: 'Claude rejected the request images.',
  UsageLimitReached: 'The Claude account has reached its usage limit.',
  TransportFailed: 'The request could not reach Claude.',
  RateLimited: 'Claude temporarily limited the request rate.',
  ProviderFailed: 'Claude failed to process the request on its side.',
  ProviderUnavailable: 'Claude could not authenticate or access the requested model.',
  InvalidRequest: 'Claude rejected the request as invalid.',
  StreamFailed: 'Claude CLI returned an unsuccessful result.',
}

const apiErrorReasons = new Map<string, keyof typeof failureMessages>([
  ['usage_limit_reached', 'UsageLimitReached'],
  ['connection_failed', 'TransportFailed'],
])

const statusReason = (status: CliResult['api_error_status']) => {
  if (status === 408) {
    return 'TransportFailed'
  }

  if (status === 429) {
    return 'RateLimited'
  }

  if (status === 401 || status === 403 || status === 404) {
    return 'ProviderUnavailable'
  }

  const code = status ?? 0

  if (code === 409 || code >= 500) {
    return 'ProviderFailed'
  }

  return code >= 400 ? 'InvalidRequest' : 'StreamFailed'
}

const isImageRejection = (result: CliResult, hasImages: boolean) =>
  result.terminal_reason === 'image_error' ||
  (hasImages && (result.api_error_status === 413 || result.api_error_type === 'request_too_large'))

type SentMedia = { readonly images: boolean; readonly documents: boolean }

const failureReason = (result: CliResult, sent: SentMedia) => {
  const details = [result.result, result.error, result.api_error, ...(result.errors ?? [])]

  if (isImageRejection(result, sent.images)) {
    return 'ImageRejected'
  }

  if (result.terminal_reason === 'prompt_too_long' || details.some(isContextOverflowText)) {
    return 'ContextOverflow'
  }

  const reason =
    apiErrorReasons.get(result.api_error ?? '') ?? statusReason(result.api_error_status)

  return sent.documents && isDocumentRejection(reason, details) ? 'ImageRejected' : reason
}

const resultFailure = (result: CliResult, sent: SentMedia) => {
  const reason = failureReason(result, sent)

  const detail = result.result
    ?.split(/[\r\n\u0085\p{Zl}\p{Zp}]/u, 1)[0]
    ?.replaceAll(
      /\p{Bidi_Control}/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    )
    .trim()
    .slice(0, 300)

  const summary = failureMessages[reason]

  return new ProviderError({
    reason,
    message: detail ? `${summary} ${detail}` : summary,
    recordedMessage: summary,
  })
}

const rateLimitBillingError = (
  message: Extract<CliMessage, { type: 'rate_limit_event' }>,
  allowUsageCredits: boolean,
) => {
  if (Option.isNone(message.info)) {
    return invalidResponse('Malformed Claude CLI rate limit information.')
  }

  if (message.info.value.isUsingOverage && !allowUsageCredits) {
    return new ProviderError({
      reason: 'BillingRestricted',
      message:
        'Claude charged this request to usage credits. Further requests in this run stopped.',
    })
  }

  return undefined
}

export const billingError = (message: CliMessage, allowUsageCredits: boolean) => {
  if (message.type === 'result' && !isSuccess(message)) {
    const details = [message.error, ...(message.errors ?? [])]

    if (
      message.api_error === 'model_requires_usage_credits' ||
      message.api_error === 'long_context_credits_required' ||
      details.some(isCreditsRejectionText)
    ) {
      return new ProviderError({
        reason: 'BillingRestricted',
        message: 'Claude rejected the request on plan limits and requires usage credits.',
      })
    }
  }

  return message.type === 'rate_limit_event'
    ? rateLimitBillingError(message, allowUsageCredits)
    : undefined
}

const historyReplyDeadline = '30 seconds'

const awaitHistoryReply = <A>(effect: Effect.Effect<A, ProviderError>, expected: string) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: historyReplyDeadline,
      orElse: () =>
        Effect.fail(
          new ProviderError({
            reason: 'InactivityTimeout',
            message: `Claude Code did not ${expected} within ${historyReplyDeadline}.`,
          }),
        ),
    }),
  )

const readInitialize = Effect.fnUntraced(
  function* (process: ClaudeProcess, exchange: ToolExchange) {
    const id = crypto.randomUUID()

    yield* process.write(initializeLine(id))

    while (true) {
      const message = yield* process.read

      if (message.type === 'control_request') {
        yield* exchange.control(message)
      } else if (message.type === 'control_response' && message.response.request_id === id) {
        return message.response.subtype === 'success' ? message.response.response : undefined
      }
    }
  },
  (effect) => awaitHistoryReply(effect, 'report its account and models'),
)

const replayIdentity = Effect.fnUntraced(function* (
  process: ClaudeProcess,
  exchange: ToolExchange,
  model: string,
  resolveAlias: boolean,
  reminder: AccountReminder | undefined,
) {
  if (!resolveAlias && !reminder?.launches.length) {
    return { model, reminder: undefined }
  }

  const initialized = yield* readInitialize(process, exchange)

  return {
    model: resolveAlias ? (resolvedModelFrom(initialized, model) ?? model) : model,
    reminder: accountEmailFrom(initialized) === reminder?.email ? reminder : undefined,
  }
})

export const importHistory = Effect.fnUntraced(function* (
  process: ClaudeProcess,
  exchange: ToolExchange,
  request: ModelRequest,
  aliases: ToolAliases,
  cacheTtl: PromptCacheTtl,
  checkBilling: Effect.Effect<void, ProviderError>,
  images: Parameters<typeof structuredHistory>[4],
  reminder?: AccountReminder,
) {
  const resolveAlias = hasDifferentSigner(request.messages, request.model)

  if (resolveAlias && !structuredHistory(request.messages, undefined, aliases, cacheTtl, images)) {
    return { _tag: 'Unrepresentable' } as const
  }

  const { model, reminder: confirmed } = yield* replayIdentity(
    process,
    exchange,
    request.model,
    resolveAlias,
    reminder,
  )

  const history = structuredHistory(request.messages, model, aliases, cacheTtl, images, confirmed)

  if (!history) {
    return { _tag: 'Unrepresentable' } as const
  }

  yield* checkBilling

  for (const frame of history.held) {
    if (frame._tag === 'Assistant') {
      yield* process.write(assistantLine(model, frame.content))

      continue
    }

    yield* process.write(userLine(frame.content, true))

    if (
      !(yield* confirmImport(process, exchange, checkBilling, {
        images: frame.content.some(
          (block) =>
            block.type === 'image' ||
            (block.type === 'tool_result' &&
              typeof block.content !== 'string' &&
              block.content.some(({ type }) => type === 'image')),
        ),
        documents: frame.content.some(({ type }) => type === 'document'),
      }))
    ) {
      return { _tag: 'Rejected' } as const
    }
  }

  yield* checkBilling

  const startedAt = yield* writeForResponse(process, userLine(history.last.content))

  return { _tag: 'Imported', startedAt } as const
})

const confirmImport = Effect.fnUntraced(
  function* (
    process: ClaudeProcess,
    exchange: ToolExchange,
    checkBilling: Effect.Effect<void, ProviderError>,
    sent: SentMedia,
  ) {
    while (true) {
      const message = yield* process.read

      yield* checkBilling

      switch (message.type) {
        case 'result':
          if (!isSuccess(message) && failureReason(message, sent) === 'ImageRejected') {
            return yield* resultFailure(message, sent)
          }

          return isSuccess(message) && !message.result
        case 'stream_event':
          return false
        case 'control_request':
          yield* exchange.control(message)

          break
        default:
          break
      }
    }
  },
  (effect) => awaitHistoryReply(effect, 'confirm the history import'),
)

export const streamEpisode = (
  process: ClaudeProcess,
  exchange: ToolExchange,
  dispatch: { readonly startedAt: bigint } | { readonly held: ToolExchange },
  checkBilling: Effect.Effect<void, ProviderError>,
  park: (items: ReadonlyArray<ResponseItem>, held: ToolExchange | undefined) => Effect.Effect<void>,
  sent: SentMedia = { images: false, documents: false },
) => {
  let response = 'startedAt' in dispatch ? startResponse(dispatch.startedAt) : dispatch
  let candidate: ResponseEnd | undefined
  let hasClaim = false
  let unconfirmed: Array<Extract<ProviderEvent, { _tag: 'ItemClosed' }>> = []
  let malformedBlock = false
  const items: Array<ResponseItem> = []

  const finish = (event: ResponseEnd, held?: ToolExchange) =>
    checkBilling.pipe(Effect.andThen(park(items, held)), Effect.as([event]))

  const handoff = () => (candidate && hasClaim ? finish(candidate, exchange) : Effect.succeed([]))

  const closeItem = ({ item, itemIndex }: Extract<ProviderEvent, { _tag: 'ItemClosed' }>) => {
    const closed = item._tag === 'ToolCall' ? exchange.register(item) : item

    if (!closed) {
      return Effect.fail(invalidResponse('Claude repeated a streamed tool call ID.'))
    }

    unconfirmed.push({ _tag: 'ItemClosed', item: closed, itemIndex })

    return Effect.void
  }

  const confirmItems = Effect.suspend(() => {
    if (malformedBlock) {
      return Effect.fail(invalidResponse('Malformed Claude CLI streamed tool block.'))
    }

    const confirmed = unconfirmed

    unconfirmed = []

    items.push(...confirmed.map(({ item }) => item))

    return Effect.succeed<ReadonlyArray<ProviderEvent>>(confirmed)
  })

  const reduce = Effect.fnUntraced(function* (api: ApiEvent) {
    if ('held' in response) {
      const startedAt = response.held.answeredAt()

      if (api.type !== 'message_start' || startedAt === undefined) {
        return yield* invalidResponse(
          'Claude started another response before receiving all held tool results.',
        )
      }

      response = startResponse(startedAt)
    }

    const step = reduceEvent(response, api)

    response = step.state

    if (step.cut) {
      return yield* new ProviderError({
        reason: 'TransportFailed',
        message: 'The Claude response stream was cut before the response ended.',
      })
    }

    if (step.invalid && api.type !== 'content_block_stop') {
      return yield* invalidResponse('Malformed Claude CLI streamed tool block.')
    }

    malformedBlock ||= step.invalid === true

    return { event: step.event, confirmed: step.confirms ? yield* confirmItems : [] }
  })

  const translate = Effect.fnUntraced(function* (api: ApiEvent) {
    const { event, confirmed } = yield* reduce(api)

    if (!event) {
      return confirmed
    }

    if (event._tag === 'ItemClosed') {
      yield* closeItem(event)

      return confirmed
    }

    if (event._tag === 'TextDelta') {
      return [...confirmed, event]
    }

    candidate = event

    return [...confirmed, ...(yield* handoff())]
  })

  const control = Effect.fnUntraced(function* (message: ControlRequest) {
    const pending = 'held' in response ? response.held : undefined
    const claimed = yield* (pending ?? exchange).control(message)

    if (pending || !claimed) {
      return []
    }

    hasClaim = true

    return yield* handoff()
  })

  const complete = (result: CliResult) => {
    if (!isSuccess(result)) {
      return Effect.fail(resultFailure(result, sent))
    }

    if (malformedBlock) {
      return Effect.fail(invalidResponse('Malformed Claude CLI streamed tool block.'))
    }

    if (unconfirmed.length > 0) {
      return Effect.fail(
        invalidResponse('Claude completed before its streamed response reported a stop reason.'),
      )
    }

    if (exchange.requiresHandoff() || 'held' in response) {
      return Effect.fail(
        invalidResponse('Claude completed without handing off the streamed tool calls.'),
      )
    }

    if (result.result && !items.some((item) => item._tag === 'AssistantText' && item.text)) {
      return Effect.fail(
        invalidResponse('Claude returned answer text without a closed text block.'),
      )
    }

    return finish(candidate ?? endResponse(response, result.receivedAt, readUsage(result.usage)))
  }

  const handle = (
    message: CliMessage,
  ): Effect.Effect<ReadonlyArray<ProviderEvent>, ProviderError> => {
    switch (message.type) {
      case 'stream_event':
        return translate(message.event)
      case 'control_request':
        return control(message)
      case 'result':
        return complete(message)
      case 'rate_limit_event':
        return Effect.succeed(quotaEvents(message))
      default:
        return Effect.succeed([])
    }
  }

  const read = process.read.pipe(
    Effect.timeoutOrElse({
      duration: '4 minutes',
      orElse: () =>
        Effect.fail(
          new ProviderError({
            reason: 'InactivityTimeout',
            message: 'Claude CLI sent no output for four minutes.',
          }),
        ),
    }),
    Effect.tap(() => checkBilling),
    Effect.flatMap(handle),
  )

  return Stream.fromIterableEffectRepeat(read).pipe(
    Stream.takeUntil((event) => event._tag === 'ResponseEnded'),
  )
}
