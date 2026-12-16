import { projectFinalAnswer } from '@harness/agent-loop/final-answer'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

type Response = Extract<ThreadEvent, { _tag: 'ResponseEnded' }>

type Item = Extract<ThreadEvent, { _tag: 'ItemCompleted' }>

type Run = {
  retriedFirst?: boolean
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

const collectRuns = (history: ReadonlyArray<ThreadEvent>) => {
  const runs = new Map<RunId, Run>()
  const finalParts = new Map<number, 'Part' | 'Last'>()

  for (const [index, event] of history.entries()) {
    if (event._tag === 'RunEnded') {
      const parts = projectFinalAnswer(history, index)

      for (const [position, { sequence }] of parts.entries()) {
        finalParts.set(sequence, position === parts.length - 1 ? 'Last' : 'Part')
      }
    }

    if (event._tag === 'ResponseEnded' || event._tag === 'ResponseRetryScheduled') {
      const run: Run = runs.get(event.runId) ?? { responses: [] }

      if (event._tag === 'ResponseEnded') {
        run.responses.push(event)
      } else {
        run.retriedFirst ??= run.responses.length === 0
      }

      runs.set(event.runId, run)
    }
  }

  return { runs, finalParts }
}

export const projectResponses = (history: ReadonlyArray<ThreadEvent>) => {
  const { lastRunId } = projectThreadRun(history)
  const { runs, finalParts } = collectRuns(history)
  const usage = new Map(Array.from(runs, ([id, run]) => [id, totals(run)]))

  const answer = ({ runId, sequence }: Item) => {
    const part = finalParts.get(sequence)

    if (!part) {
      return {}
    }

    const runUsage = usage.get(runId)

    return {
      final: true as const,
      ...(runUsage && part === 'Last' && { runUsage }),
    }
  }

  return { answer, runUsage: lastRunId === undefined ? undefined : usage.get(lastRunId) }
}
