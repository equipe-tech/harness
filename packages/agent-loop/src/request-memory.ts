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
import { compactionWindow } from './history-compaction.ts'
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

const addEvidence = Effect.fnUntraced(function* (
  overlay: Annotations,
  store: ThreadStore['Service'],
  thread: ThreadId,
  at: number,
  user: User,
  sequence: number,
  cut: Cut,
  budget: number,
) {
  const { stats, notes } = overlay
  const room = budget - stats.characters

  if (room < 240) {
    return
  }

  const original = yield* readPriorRequest(store, thread, sequence, cut)

  if (!original) {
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
})

const restoredEvidence = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  thread: ThreadId,
  context: ModelContext,
  cut: Cut,
  overlay: Annotations,
  budget: number,
) {
  const sources = new Set<number>()

  for (const [index, message] of Array.from(contextMessages(context).entries()).toReversed()) {
    if (message._tag !== 'UserMessage') {
      continue
    }

    for (const { source } of priorRequests(cut, message)) {
      if (sources.has(source)) {
        continue
      }

      sources.add(source)

      yield* addEvidence(overlay, store, thread, index, message, source, cut, budget)

      if (sources.size >= maxReferenced) {
        return overlay
      }
    }
  }

  return overlay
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

  const compose = Effect.fnUntraced(function* (value: ModelContext, cut?: Cut) {
    const memory = read ? yield* read(thread) : undefined
    const overlay = annotations(approvedContext(memory, window, hasRecall))

    return cut && memory && reinsertHistory && hasRecall
      ? yield* restoredEvidence(store, thread, value, cut, overlay, memoryBudget(window))
      : overlay
  })

  const previous = Option.getOrUndefined(latestCompaction(events))
  const initial = yield* compose(context, previous)

  const refresh = (messages: ModelRequest['messages'], value: ModelContext, cut?: Cut) =>
    Effect.map(compose(value, cut ?? previous), (overlay) => frame(overlay, messages))

  return {
    characters: initial.stats.characters,
    include: (messages: ModelRequest['messages'], value: ModelContext, cut?: Cut) =>
      cut ? refresh(messages, value, cut) : Effect.succeed(frame(initial, messages)),
    refresh,
  }
})
