import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import {
  assumedCharactersPerToken,
  compactionTrigger,
  compactionWindow,
  estimateContext,
  planCompaction,
  retainedTokens,
  summaryCharacters,
  triggerFraction,
} from './history-compaction.ts'
import type { CompactionInput, EstimateInput } from './history-compaction.ts'
import { latestInheritedCompaction } from './history-scan.ts'
import { planInheritedCompaction } from './inherited-compaction.ts'
import { imageBytes, inheritedContext, inheritedViews } from './inherited-context.ts'
import type { InheritedCut } from './inherited-context.ts'
import { coversInherited } from './inherited-history.ts'
import { modelContext } from './model-context.ts'
import { hasRequestImages } from './model-provider.ts'
import type { ModelCapability, ModelSettings } from './model-provider.ts'
import type { InheritedHistory, ParentRun, ParentThreads } from './parent-threads.ts'
import { projectRequestInput, withheldThrough } from './request-attachments.ts'
import { openedThreadNote, sideChatNote } from './side-chat-role.ts'
import { contextMessages } from './thread-projections.ts'
import type { ModelContext } from './thread-projections.ts'
import { projectThreadRun } from './thread-status.ts'

const lastRun = ({ events }: InheritedHistory): ParentRun | undefined => {
  const { lastRunId } = projectThreadRun(events)

  return lastRunId === undefined ? undefined : { runId: lastRunId, events }
}

const sentImageBytes = (
  context: ModelContext,
  model: Parameters<typeof projectRequestInput>[1],
  events: ReadonlyArray<ThreadEvent>,
) => {
  const messages = contextMessages(projectRequestInput(context, model, withheldThrough(events)))

  return hasRequestImages(messages) ? imageBytes(messages) : 0
}

const requestModel = (capability: Option.Option<ModelCapability>) =>
  Option.getOrElse(capability, () => ({ imageInput: false as const }))

export const inheritedProjection = (capability: Option.Option<ModelCapability>) => ({
  project: inheritedViews(requestModel(capability)),
  ratios: new WeakMap<InheritedHistory, number>(),
})

export const makeRequestInheritance = (
  {
    inherited: link,
    sideChat,
    captain,
  }: Pick<ModelSettings['Service'], 'inherited' | 'sideChat' | 'captain'>,
  capability: Option.Option<ModelCapability>,
  parents: ParentThreads['Service'] | undefined,
  { project, ratios } = inheritedProjection(capability),
) => {
  if (!link || !parents) {
    return undefined
  }

  const model = requestModel(capability)
  const note = sideChat ? sideChatNote(link, sideChat, captain) : openedThreadNote(link)

  const view = (
    history: InheritedHistory | undefined,
    context: ModelContext,
    events: ReadonlyArray<ThreadEvent>,
    cut: InheritedCut | undefined,
  ) =>
    project(
      {
        history,
        cut,
        usedImageBytes: sentImageBytes(context, model, events),
        withholdImages: withheldThrough(events).cell > 0,
      },
      note,
    )

  const parentRatio = (
    history: InheritedHistory,
    { model, systemPrompt, tools }: EstimateInput,
  ) => {
    const known = ratios.get(history)

    if (known !== undefined) {
      return known
    }

    const { charactersPerToken } = estimateContext(
      { events: history.events, model, systemPrompt, tools },
      inheritedContext(history, undefined),
    )

    ratios.set(history, charactersPerToken)

    return charactersPerToken
  }

  const measure = (
    history: InheritedHistory | undefined,
    source: EstimateInput,
    context = modelContext(source.events),
  ) => {
    const recorded = latestInheritedCompaction(source.events)
    const current = view(history, context, source.events, recorded)

    const inherited = {
      sent: current.size,
      request: current.size,
      guided: current.guided,
      charactersPerToken:
        history && !history.earlier ? parentRatio(history, source) : assumedCharactersPerToken,
    }

    return { recorded, current, inherited, ...estimateContext({ ...source, inherited }, context) }
  }

  const plan = (
    history: InheritedHistory | undefined,
    input: CompactionInput,
    context: ModelContext,
  ): ReadonlyArray<ThreadEventData> => {
    const { events, reason } = input

    const { recorded, current, inherited, tokens, charactersPerToken } = measure(
      history,
      input,
      context,
    )

    const measured = { ...input, inherited }
    const window = compactionWindow(input.model)
    const trigger = compactionTrigger(input, window)

    if (reason === 'Trigger' && tokens < trigger) {
      return []
    }

    const inheritedTokens = current.size.characters / charactersPerToken + current.size.imageTokens

    const first =
      history &&
      planInheritedCompaction({
        history,
        recorded,
        runId: input.runId,
        retained: retainedTokens(input, window, tokens, trigger) - (tokens - inheritedTokens),
        charactersPerToken,
        budget: summaryCharacters(window, charactersPerToken),
        fileOperations: input.fileOperations,
        measure: (cut) => view(history, context, events, cut).size,
      })

    if (!first) {
      return Option.toArray(planCompaction(measured, context))
    }

    const next = view(history, context, events, first)

    const remaining = {
      ...input,
      inherited: { ...inherited, request: next.size, guided: next.guided },
    }

    const enough =
      reason === 'Overflow' &&
      estimateContext(remaining, context).tokens <= triggerFraction * Math.min(window, tokens)

    return enough ? [first] : [first, ...Option.toArray(planCompaction(remaining, context))]
  }

  const observe = (runId: RunId) =>
    sideChat
      ? Effect.map(parents.status(link.from), (status) => [
          { _tag: 'ParentObserved', runId, ...status } as const,
        ])
      : Effect.succeed([])

  const load = (events: ReadonlyArray<ThreadEvent>) =>
    coversInherited(latestInheritedCompaction(events), link)
      ? Effect.succeed(undefined)
      : parents.history(link)

  const toolOwner = Effect.fnUntraced(function* (history: InheritedHistory | undefined) {
    if (!sideChat) {
      return undefined
    }

    const run = history ? lastRun(history) : yield* parents.lastRun(link)

    return { threadId: link.from, ...run }
  })

  return { load, toolOwner, measure, observe, plan, view }
}

export type RequestInheritance = NonNullable<ReturnType<typeof makeRequestInheritance>>
