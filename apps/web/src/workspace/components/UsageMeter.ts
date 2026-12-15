import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

type RunUsage = NonNullable<ThreadDetail['runUsage']>

const compact = new Intl.NumberFormat('en-US', { notation: 'compact' })

export const tokenCount = (tokens: number) => compact.format(tokens).replace('K', 'k')

export const cacheShare = ({
  inputTokens,
  cacheReadTokens,
}: Extract<RunUsage, { inputTokens: number }>) =>
  inputTokens > 0 ? `${Math.round((100 * cacheReadTokens) / inputTokens)}%` : undefined

export const usageSummary = <M>(h: Html.H<M>, usage: RunUsage) => {
  if (!('inputTokens' in usage)) {
    return undefined
  }

  const { inputTokens, outputTokens, tokensPerSecond } = usage
  const share = cacheShare(usage)
  const cached = share === undefined ? '' : ` (${share} cached)`
  const speed = tokensPerSecond === undefined ? '' : ` · ↓ ${tokensPerSecond} t/s`
  const rate = tokensPerSecond === undefined ? '' : `, ${tokensPerSecond} output tokens per second`
  const label = `${inputTokens} input tokens${cached}, ${outputTokens} output tokens${rate}`

  return h.span
    .class('run-usage')
    .attrs({ 'aria-live': 'off', title: label })
    .children(
      h.span.class('visually-hidden').children(label),
      h.span
        .attr('aria-hidden', 'true')
        .children(`${tokenCount(inputTokens)}↑${cached} ${tokenCount(outputTokens)}↓${speed}`),
    )
}

export const usageMeter = <M>(h: Html.H<M>, label: string, value: number) =>
  h.span
    .class('metric')
    .attr('data-limit', value >= 100 ? '' : undefined)
    .children(
      h.span(label),
      h.meter.attrs({ min: '0', max: '100', value: String(value), 'aria-label': label }),
      h.span.class('metric-value').children(`${value}%`),
    )
