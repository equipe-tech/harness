import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

type Response = Extract<ThreadEvent, { _tag: 'ResponseEnded' }>

type Item = Extract<ThreadEvent, { _tag: 'ItemCompleted' }>

type Run = {
  retriedFirst?: boolean
  ended?: ResponseId
  final?: ResponseId
  lastText?: number
  closed?: true
  readonly responses: Array<Response>
}

const generationRate = (responses: ReadonlyArray<Response>) => {
  let generationMs = 0
  let timedTokens = 0

  for (const { usage, timing } of responses) {
    if (timing && timing.generationMs > 0 && usage.output > 0) {
      generationMs += timing.generationMs

      timedTokens += usage.output
    }
  }

  return generationMs > 0
    ? { tokensPerSecond: Math.round((timedTokens * 1000) / generationMs) }
    : {}
}

const totals = ({ responses, retriedFirst }: Run): ThreadDetail['runUsage'] => {
  const sum = (read: (response: Response) => number) =>
    responses.reduce((total, response) => total + read(response), 0)

  const cacheReadTokens = sum(({ usage }) => usage.cacheRead)
  const cacheWriteTokens = sum(({ usage }) => usage.cacheWrite)
  const inputTokens = sum(({ usage }) => usage.input) + cacheReadTokens + cacheWriteTokens
  const outputTokens = sum(({ usage }) => usage.output)
  const first = retriedFirst ? undefined : responses[0]?.timing

  if (inputTokens + outputTokens === 0) {
    return first && { timeToFirstTokenMs: first.timeToFirstTokenMs }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...generationRate(responses),
    ...(first && { timeToFirstTokenMs: first.timeToFirstTokenMs }),
  }
}

const responseEvent = (event: ThreadEvent) =>
  event._tag === 'ResponseEnded' ||
  event._tag === 'ItemCompleted' ||
  event._tag === 'ResponseRetryScheduled' ||
  event._tag === 'RunCancelled' ||
  event._tag === 'RunEnded'

type RunStop = Extract<ThreadEvent, { _tag: 'RunCancelled' | 'RunEnded' }>

const closeRun = (run: Run, event: RunStop) => {
  run.closed = true

  if (event._tag === 'RunEnded' && run.ended && event.failure === undefined) {
    run.final = run.ended
  }
}

const collectRuns = (history: ReadonlyArray<ThreadEvent>) => {
  const runs = new Map<RunId, Run>()

  for (const event of history.values().filter(responseEvent)) {
    const run: Run = runs.get(event.runId) ?? { responses: [] }

    if (event._tag === 'ResponseEnded') {
      run.responses.push(event)

      run.ended = event.responseId
    } else if (event._tag === 'RunCancelled' || event._tag === 'RunEnded') {
      closeRun(run, event)
    } else {
      delete run.ended

      if (event._tag === 'ResponseRetryScheduled') {
        run.retriedFirst ??= run.responses.length === 0
      } else if (event.item._tag === 'AssistantText') {
        run.lastText = event.sequence
      }
    }

    runs.set(event.runId, run)
  }

  return runs
}

export const projectResponses = (history: ReadonlyArray<ThreadEvent>) => {
  const { lastRunId } = projectThreadRun(history)
  const runs = collectRuns(history)
  const usage = new Map(Array.from(runs, ([id, run]) => [id, totals(run)]))

  const answer = ({ runId, responseId, sequence }: Item) => {
    const run = runs.get(runId)

    const last = sequence === run?.lastText
    const forkable = last && run?.closed === true && { forkable: true as const }

    if (run?.final !== responseId) {
      return { ...forkable }
    }

    const runUsage = usage.get(runId)

    return {
      final: true as const,
      ...forkable,
      ...(runUsage && last && { runUsage }),
    }
  }

  return { answer, runUsage: lastRunId === undefined ? undefined : usage.get(lastRunId) }
}
