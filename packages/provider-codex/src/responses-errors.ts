import { ProviderError } from '@harness/agent-loop/model-provider'
import { Schema } from 'effect'

const WireError = Schema.Struct({
  code: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

export const ErrorBody = Schema.Struct({ error: WireError })

const rateCodes = new Set(['rate_limit_exceeded', 'usage_limit_reached'])

const unavailableStatus = (status: number) => status === 401 || status === 403 || status >= 500

export const responsesFailure = (
  status?: number,
  ...descriptors: ReadonlyArray<string | null | undefined>
) => {
  const code = descriptors.find(
    (value) =>
      value &&
      (value === 'usage_not_included' ||
        value === 'context_length_exceeded' ||
        rateCodes.has(value)),
  )

  if (code === 'usage_not_included') {
    return new ProviderError({
      reason: 'ProviderUnavailable',
      message: 'The ChatGPT plan does not include Codex access.',
    })
  }

  const rateCode = code && rateCodes.has(code) ? code : undefined

  if (status === 429 || rateCode) {
    return new ProviderError({
      reason: 'RateLimited',
      message: `ChatGPT Responses rejected the request (${rateCode ?? 'HTTP 429'}).`,
    })
  }

  if (code === 'context_length_exceeded') {
    return new ProviderError({
      reason: 'InvalidRequest',
      message: 'ChatGPT Responses context length exceeded.',
    })
  }

  if (status === undefined) {
    return new ProviderError({
      reason: 'StreamFailed',
      message: 'ChatGPT Responses reported a failed response.',
    })
  }

  return new ProviderError({
    reason: unavailableStatus(status) ? 'ProviderUnavailable' : 'InvalidRequest',
    message: `ChatGPT Responses rejected the request (HTTP ${status}).`,
  })
}
