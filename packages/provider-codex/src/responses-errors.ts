import { ProviderError } from '@harness/agent-loop/model-provider'
import { Schema } from 'effect'

const WireError = Schema.Struct({
  code: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  param: Schema.optionalKey(Schema.NullOr(Schema.String)),
  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

export const ErrorBody = Schema.Struct({ error: WireError })

const usageCodes = new Set([
  'usage_limit_reached',
  'insufficient_quota',
  'billing_hard_limit_reached',
])

const rateCode = 'rate_limit_exceeded'

const namesImage = (value: string | null | undefined) =>
  value !== undefined && value !== null && /(?:^|[^a-z])images?(?:[^a-z]|$)/i.test(value)

const isImageRejection = (
  status: number,
  hasImages: boolean,
  descriptors: ReadonlyArray<string | null | undefined>,
) =>
  (status === 400 && descriptors.some(namesImage)) ||
  (hasImages && (status === 413 || (status === 400 && descriptors.includes('request_too_large'))))

const imageRejected = () =>
  new ProviderError({
    reason: 'ImageRejected',
    message: 'ChatGPT Responses rejected the request images.',
  })

export const responsesHttpFailure = (
  status: number,
  error: typeof WireError.Type | undefined,
  hasImages: boolean,
) =>
  isImageRejection(status, hasImages, [error?.code, error?.type, error?.param, error?.message])
    ? imageRejected()
    : responsesFailure(status, error?.code, error?.type)

const reportsImageDecodeError = (error: typeof WireError.Type | undefined) =>
  error?.type === 'invalid_request_error' &&
  error.code === null &&
  error.param === null &&
  error.message?.startsWith('input_image image_url could not parse image: ')

export const responsesStreamFailure = (
  code: string | null | undefined,
  error: typeof WireError.Type | undefined,
  hasImages: boolean,
) =>
  hasImages && code === undefined && reportsImageDecodeError(error)
    ? imageRejected()
    : responsesFailure(undefined, code, error?.code, error?.type)

const statusReason = (status: number) => {
  if (status >= 500) {
    return 'ProviderFailed'
  }

  return status === 401 || status === 403 ? 'ProviderUnavailable' : 'InvalidRequest'
}

const isErrorIdentifier = (value: string | null | undefined): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value)

const httpFailure = (status: number, identifier?: string) =>
  new ProviderError({
    reason: statusReason(status),
    message: `ChatGPT Responses rejected the request (HTTP ${status}${identifier ? `: ${identifier}` : ''}).`,
  })

const streamFailure = (descriptors: ReadonlyArray<string | null | undefined>) => {
  const identifier = descriptors.find(isErrorIdentifier)

  return new ProviderError({
    reason: 'StreamFailed',
    message: `ChatGPT Responses reported a failed response${identifier ? ` (${identifier})` : ''}.`,
  })
}

export const responsesFailure = (
  status?: number,
  ...descriptors: ReadonlyArray<string | null | undefined>
): ProviderError => {
  if (status === 401) {
    return httpFailure(status, descriptors.find(isErrorIdentifier))
  }

  const code = descriptors.find(
    (value) =>
      value &&
      (value === 'usage_not_included' ||
        value === 'context_length_exceeded' ||
        value === rateCode ||
        usageCodes.has(value)),
  )

  if (code === 'usage_not_included') {
    return new ProviderError({
      reason: 'ProviderUnavailable',
      message: 'The ChatGPT plan does not include Codex access.',
    })
  }

  if (code && usageCodes.has(code)) {
    return new ProviderError({
      reason: 'UsageLimitReached',
      message: `The ChatGPT account has no usage left (${code}).`,
    })
  }

  if (status === 429 || code === rateCode) {
    return new ProviderError({
      reason: 'RateLimited',
      message: `ChatGPT Responses rejected the request (${code === rateCode ? code : 'HTTP 429'}).`,
    })
  }

  if (code === 'context_length_exceeded') {
    return new ProviderError({
      reason: 'ContextOverflow',
      message: 'ChatGPT Responses context length exceeded.',
    })
  }

  if (status === undefined) {
    return streamFailure(descriptors)
  }

  return httpFailure(status)
}
