import type { RunId, ThreadId } from '@harness/contracts/ids'
import { threadReferenceId } from '@harness/contracts/mention'
import type { SummaryExcerpt, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { latestCompaction } from './history-scan.ts'
import { compileSummary } from './history-summary.ts'
import { inheritedContext } from './inherited-context.ts'
import type { InheritedCut } from './inherited-context.ts'
import type { InheritedCompaction } from './operational-state.ts'
import type { InheritedHistory } from './parent-threads.ts'
import { requestSize } from './request-size.ts'
import type { RequestSize } from './request-size.ts'
import { entryMessages } from './thread-projections.ts'
import type { FileOperations } from './tool-registry.ts'

type InheritedCompactionData = Extract<ThreadEventData, { _tag: 'InheritedHistoryCompacted' }>

type Excerpts = {
  readonly excerpts: ReadonlyArray<SummaryExcerpt>
  readonly dropped: number
}

type Recorded = InheritedCut & Excerpts

type SummaryOptions = { readonly budget: number; readonly fileOperations: FileOperations }

const threadLabel = '(from thread '

const fromThread = (from: ThreadId, { excerpts, dropped }: Excerpts): Excerpts => ({
  dropped,
  excerpts: excerpts.map((excerpt) =>
    excerpt.text.startsWith(threadLabel)
      ? excerpt
      : {
          ...excerpt,
          text: `${threadLabel}${JSON.stringify(threadReferenceId(from))}) ${excerpt.text}`,
        },
  ),
})

const earlierExcerpts = (
  { earlier, link, summarized }: InheritedHistory,
  options: SummaryOptions,
): Excerpts => {
  if (!link) {
    return { excerpts: [], dropped: 0 }
  }

  return fromThread(
    link.from,
    earlier
      ? compileInherited(earlier, summarized, earlier.through + 1, options)
      : (summarized ?? { excerpts: [], dropped: 0 }),
  )
}

const compileInherited = (
  history: InheritedHistory,
  recorded: Recorded | undefined,
  until: number,
  options: SummaryOptions,
): ReturnType<typeof compileSummary> => {
  const { events, from } = history
  const source = { ...options, events, thread: JSON.stringify(threadReferenceId(from)) }

  if (recorded) {
    return compileSummary({ ...source, from: recorded.firstKept, until, stored: recorded })
  }

  const own = Option.getOrUndefined(latestCompaction(events))
  const before = earlierExcerpts(history, options)

  return compileSummary({
    ...source,
    from: own?.firstKept ?? 1,
    until,
    ...(own && { releasedFrom: own.runId }),
    stored: {
      excerpts: [...before.excerpts, ...(own?.excerpts ?? [])],
      dropped: before.dropped + (own?.dropped ?? 0),
    },
  })
}

type InheritedPlan = {
  readonly history: InheritedHistory
  readonly recorded: InheritedCompaction | undefined
  readonly runId: RunId
  readonly retained: number
  readonly charactersPerToken: number
  readonly budget: number
  readonly fileOperations: FileOperations
  readonly measure: (cut: InheritedCut | undefined) => RequestSize
}

export const planInheritedCompaction = ({
  history,
  recorded,
  runId,
  retained,
  charactersPerToken,
  budget,
  fileOperations,
  measure,
}: InheritedPlan): InheritedCompactionData | undefined => {
  const weight = ({ characters, imageTokens }: RequestSize) =>
    characters + Math.ceil(imageTokens * charactersPerToken)

  let firstKept = history.through + 1
  let kept = 0

  for (const entry of inheritedContext(history, recorded).tail.toReversed()) {
    kept += weight(requestSize(entryMessages(entry))) / charactersPerToken

    if (kept > retained) {
      break
    }

    firstKept = entry.sequence
  }

  if (recorded && firstKept <= recorded.firstKept) {
    return undefined
  }

  const before = weight(measure(recorded))
  const available = before - weight(measure({ firstKept, summary: '' })) - 1

  if (available <= 0) {
    return undefined
  }

  const compiled = compileInherited(history, recorded, firstKept, {
    budget: Math.min(budget, available),
    fileOperations,
  })

  return weight(measure({ firstKept, summary: compiled.summary })) < before
    ? { _tag: 'InheritedHistoryCompacted', runId, firstKept, ...compiled }
    : undefined
}

export const summarizeInheritedHistory = (
  history: InheritedHistory,
  recorded: InheritedCompaction | undefined,
  runId: RunId,
  options: SummaryOptions,
): InheritedCompactionData => {
  const firstKept = history.through + 1
  const compiled = compileInherited(history, recorded, firstKept, options)

  return {
    _tag: 'InheritedHistoryCompacted',
    runId,
    firstKept,
    ...compiled,
  }
}
