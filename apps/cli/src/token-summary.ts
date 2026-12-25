import type { SpanRecord } from '@harness/contracts/server-trace'

type ResponseTokens = {
  readonly model: string
  readonly threadId: string
  readonly startedAt: number
  readonly prompt: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly cacheWriteOneHour: number | undefined
}

type TokenTotals = {
  readonly responses: number
  readonly prompt: number
  readonly maxPrompt: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly cacheWriteOneHour: number | undefined
  readonly rewritten: number
}

const topThreadCount = 5

export const tokenAttribute = (span: SpanRecord, key: string) => {
  const value = span.attributes[key]

  return typeof value === 'number' ? value : undefined
}

const responseTokens = (span: SpanRecord): ReadonlyArray<ResponseTokens> => {
  const input = tokenAttribute(span, 'inputTokens')
  const output = tokenAttribute(span, 'outputTokens')
  const cacheRead = tokenAttribute(span, 'cacheReadTokens')
  const cacheWrite = tokenAttribute(span, 'cacheWriteTokens')

  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return []
  }

  return [
    {
      model: String(span.attributes['model'] ?? '-'),
      threadId: String(span.attributes['threadId'] ?? '-'),
      startedAt: span.startedAt,
      prompt: input + cacheRead + cacheWrite,
      input,
      output,
      cacheRead,
      cacheWrite,
      cacheWriteOneHour: tokenAttribute(span, 'cacheWriteOneHourTokens'),
    },
  ]
}

const rewrites = (responses: ReadonlyArray<ResponseTokens>) =>
  new Map(
    Array.from(Map.groupBy(responses, ({ threadId }) => threadId).values()).flatMap((thread) =>
      thread
        .toSorted((a, b) => a.startedAt - b.startedAt)
        .map((response, index, sorted) => {
          const previous = sorted[index - 1]

          const growth =
            previous === undefined ? response.prompt : response.prompt - previous.prompt

          return [response, Math.max(0, response.cacheWrite - Math.max(0, growth))] as const
        }),
    ),
  )

const total = (
  responses: ReadonlyArray<ResponseTokens>,
  rewritten: ReadonlyMap<ResponseTokens, number>,
): TokenTotals => {
  const sum = (value: (response: ResponseTokens) => number) =>
    responses.reduce((current, response) => current + value(response), 0)

  const oneHour = responses.flatMap(({ cacheWriteOneHour }) =>
    cacheWriteOneHour === undefined ? [] : [cacheWriteOneHour],
  )

  return {
    responses: responses.length,
    prompt: sum(({ prompt }) => prompt),
    maxPrompt: responses.reduce((current, { prompt }) => Math.max(current, prompt), 0),
    input: sum(({ input }) => input),
    output: sum(({ output }) => output),
    cacheRead: sum(({ cacheRead }) => cacheRead),
    cacheWrite: sum(({ cacheWrite }) => cacheWrite),
    cacheWriteOneHour:
      oneHour.length === 0 ? undefined : oneHour.reduce((current, value) => current + value, 0),
    rewritten: sum((response) => rewritten.get(response) ?? 0),
  }
}

const tokenCount = (tokens: number) => {
  if (tokens < 1000) {
    return String(tokens)
  }

  return tokens < 1_000_000
    ? `${(tokens / 1000).toFixed(1)}k`
    : `${(tokens / 1_000_000).toFixed(1)}M`
}

const hitRate = ({ cacheRead, prompt }: TokenTotals) =>
  prompt === 0 ? '-' : `${((cacheRead * 100) / prompt).toFixed(1)}%`

const totalsByKey = (
  responses: ReadonlyArray<ResponseTokens>,
  key: (response: ResponseTokens) => string,
  rewritten: ReadonlyMap<ResponseTokens, number>,
) =>
  Array.from(
    Map.groupBy(responses, key),
    ([name, group]) => [name, total(group, rewritten)] as const,
  )

export const tokenTables = (spans: ReadonlyArray<SpanRecord>) => {
  const responses = spans.flatMap(responseTokens)
  const rewritten = rewrites(responses)

  const models = totalsByKey(responses, ({ model }) => model, rewritten)
    .toSorted(([, a], [, b]) => b.prompt - a.prompt)
    .map(([model, totals]) => [
      model,
      String(totals.responses),
      tokenCount(totals.prompt),
      tokenCount(totals.cacheRead),
      tokenCount(totals.cacheWrite),
      totals.cacheWriteOneHour === undefined ? '-' : tokenCount(totals.cacheWriteOneHour),
      tokenCount(totals.input),
      tokenCount(totals.output),
      hitRate(totals),
      tokenCount(totals.rewritten),
    ])

  const threads = totalsByKey(responses, ({ threadId }) => threadId, rewritten)
    .toSorted(([, a], [, b]) => b.prompt - a.prompt)
    .slice(0, topThreadCount)
    .map(([threadId, totals]) => [
      threadId,
      String(totals.responses),
      tokenCount(totals.prompt),
      tokenCount(totals.maxPrompt),
      hitRate(totals),
      tokenCount(totals.rewritten),
    ])

  return {
    models: {
      header: [
        'MODEL',
        'RESPONSES',
        'PROMPT',
        'CACHE READ',
        'CACHE WRITE',
        '1H WRITE',
        'UNCACHED',
        'OUTPUT',
        'HIT',
        'REWRITTEN',
      ],
      rows: models,
    },
    threads: {
      header: ['THREAD', 'RESPONSES', 'PROMPT', 'MAX PROMPT', 'HIT', 'REWRITTEN'],
      rows: threads,
    },
  }
}
