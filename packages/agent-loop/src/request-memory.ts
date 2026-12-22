import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import {
  approvedContext,
  ContextExperiments,
  memoryBudget,
  MemoryReader,
  noteCharacters,
} from './context-memory.ts'
import { compactionWindow, contextLength } from './history-compaction.ts'
import { latestCompaction } from './history-scan.ts'
import { evidenceExcerpt, priorRequests, readPriorRequest } from './memory-evidence.ts'
import type { ModelProvider, ModelRequest, ModelCapability } from './model-provider.ts'
import { contextMessages, withMemoryNotes } from './thread-projections.ts'
import type { ModelContext, ModelMessage } from './thread-projections.ts'
import type { ThreadStore } from './thread-store.ts'

type Cut = Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>

type User = Extract<ModelMessage, { _tag: 'UserMessage' }>

const reminder = 'Earlier evidence, possibly incomplete. Verify the source before relying on it.'
const maxReferenced = 3

const annotations = (approved: ReturnType<typeof approvedContext>) => {
  const notes = new Map<number, string>()

  const stats = {
    characters: approved?.characters ?? 0,
    preferences: approved?.preferences ?? 0,
    decisions: approved?.decisions ?? 0,
    sources: 0,
  }

  if (approved) {
    notes.set(0, approved.text)
  }

  return { notes, stats }
}

type Annotations = ReturnType<typeof annotations>

type Evidence = {
  readonly at: number
  readonly user: User
  readonly sequence: number
  readonly original: string
}

const addEvidence = (
  { stats, notes }: Annotations,
  { at, user, sequence, original }: Evidence,
  budget: number,
) => {
  const room = budget - stats.characters

  if (room < 240) {
    return
  }

  const text = evidenceExcerpt(original, user, Math.min(900, room - 200))
  const evidence = JSON.stringify({ sequence, earlierUserText: text, excerpt: text !== original })
  const previous = notes.get(at) ?? ''
  const updated = [previous, reminder, evidence].filter(Boolean).join('\n')
  const added = noteCharacters(updated) - noteCharacters(previous)

  if (added <= room) {
    notes.set(at, updated)

    stats.characters += added

    stats.sources++
  }
}

const priorEvidence = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  thread: ThreadId,
  context: ModelContext,
  cut: Cut,
) {
  const found: Array<Evidence> = []
  const sources = new Set<number>()

  for (const [at, user] of Array.from(contextMessages(context).entries()).toReversed()) {
    if (user._tag !== 'UserMessage') {
      continue
    }

    for (const { source: sequence } of priorRequests(cut, user)) {
      if (sources.has(sequence)) {
        continue
      }

      sources.add(sequence)

      const original = yield* readPriorRequest(store, thread, sequence, cut)

      if (original) {
        found.push({ at, user, sequence, original })
      }

      if (sources.size >= maxReferenced) {
        return found
      }
    }
  }

  return found
})

const frame = (
  { stats, notes }: Annotations,
  messages: ModelRequest['messages'],
): Pick<ModelRequest, 'messages' | 'memory'> =>
  stats.characters ? { messages: withMemoryNotes(messages, notes), memory: stats } : { messages }

export const replayableMemory = Effect.fnUntraced(function* (
  { rebuildsToolHistory }: ModelProvider['Service'],
  model: string,
) {
  const read = Option.getOrUndefined(yield* Effect.serviceOption(MemoryReader))

  if (!read || !rebuildsToolHistory) {
    return read
  }

  return Effect.fnUntraced(function* (thread: ThreadId) {
    const memory = yield* read(thread)
    const { reinsertHistory } = yield* ContextExperiments

    if (!memory || (!reinsertHistory && !memory.entries.length && memory.history === 'Private')) {
      return memory
    }

    return (yield* rebuildsToolHistory(model)) ? memory : undefined
  })
})

export const requestMemory = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  thread: ThreadId,
  model: Option.Option<ModelCapability>,
  context: ModelContext,
  events: ReadonlyArray<ThreadEvent>,
  read: MemoryReader['Service'] | undefined,
  hasRecall: boolean,
  reinsertHistory: boolean,
) {
  const window = Option.isSome(model) ? compactionWindow(model.value) : 32_000

  const budget = memoryBudget(window)

  const compose = Effect.fnUntraced(function* (
    value: ModelContext,
    cut?: Cut,
    limit: number = budget,
  ) {
    const evidence =
      read && cut && reinsertHistory && hasRecall
        ? yield* priorEvidence(store, thread, value, cut)
        : []

    const memory = read ? yield* read(thread) : undefined
    const overlay = annotations(approvedContext(memory, window, hasRecall))

    if (memory) {
      for (const item of evidence) {
        addEvidence(overlay, item, limit)
      }
    }

    return overlay
  })

  const previous = Option.getOrUndefined(latestCompaction(events))
  const initial = yield* compose(context, previous)

  const smallerThanPlanned = (value: ModelContext) =>
    Math.min(
      budget,
      initial.stats.characters +
        contextLength(context, hasRecall) -
        contextLength(value, hasRecall) -
        1,
    )

  const refresh = (messages: ModelRequest['messages'], value: ModelContext, cut?: Cut) =>
    Effect.map(
      cut ? compose(value, cut, smallerThanPlanned(value)) : compose(value, previous),
      (overlay) => frame(overlay, messages),
    )

  return {
    characters: initial.stats.characters,
    include: (messages: ModelRequest['messages'], value: ModelContext, cut?: Cut) =>
      cut ? refresh(messages, value, cut) : Effect.succeed(frame(initial, messages)),
    refresh,
  }
})
