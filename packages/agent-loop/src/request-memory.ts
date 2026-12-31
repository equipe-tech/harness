import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import { approvedContext, MemoryReader } from './context-memory.ts'
import { compactionWindow } from './history-compaction.ts'
import { withMemoryNotes } from './message-batches.ts'
import type { ModelProvider, ModelRequest, ModelCapability } from './model-provider.ts'

const frame = (
  approved: ReturnType<typeof approvedContext>,
  messages: ModelRequest['messages'],
): Pick<ModelRequest, 'messages' | 'memory'> => {
  if (!approved) {
    return { messages }
  }

  const { text, ...memory } = approved

  return { messages: withMemoryNotes(messages, new Map([[0, text]])), memory }
}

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

    if (
      !memory ||
      (!memory.entries.length && !memory.notices?.length && memory.history === 'Private')
    ) {
      return memory
    }

    return (yield* rebuildsToolHistory(model)) ? memory : undefined
  })
})

export const requestMemory = Effect.fnUntraced(function* (
  thread: ThreadId,
  model: Option.Option<ModelCapability>,
  read: MemoryReader['Service'] | undefined,
  hasRecall: boolean,
) {
  const window = Option.isSome(model) ? compactionWindow(model.value) : 32_000

  const approved = read
    ? Effect.map(read(thread), (memory) => approvedContext(memory, window, hasRecall))
    : Effect.succeed(undefined)

  const initial = yield* approved

  const refresh = (messages: ModelRequest['messages']) =>
    Effect.map(approved, (latest) => frame(latest, messages))

  return {
    characters: initial?.characters ?? 0,
    include: (messages: ModelRequest['messages'], compacted: boolean) =>
      compacted ? refresh(messages) : Effect.succeed(frame(initial, messages)),
    refresh,
  }
})
