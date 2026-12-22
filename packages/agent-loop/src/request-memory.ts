import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import { approvedContext } from './context-memory.ts'
import type { MemoryReader } from './context-memory.ts'
import { compactionWindow } from './history-compaction.ts'
import type { ModelRequest, ModelCapability } from './model-provider.ts'
import { withMemoryNotes } from './thread-projections.ts'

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

const frame = (
  { stats, notes }: Annotations,
  messages: ModelRequest['messages'],
): Pick<ModelRequest, 'messages' | 'memory'> =>
  stats.characters ? { messages: withMemoryNotes(messages, notes), memory: stats } : { messages }

export const requestMemory = Effect.fnUntraced(function* (
  thread: ThreadId,
  model: Option.Option<ModelCapability>,
  read: MemoryReader['Service'] | undefined,
  hasRecall: boolean,
) {
  const window = Option.isSome(model) ? compactionWindow(model.value) : 32_000

  const load = Effect.gen(function* () {
    const memory = read ? yield* read(thread) : undefined

    return annotations(approvedContext(memory, window, hasRecall))
  })

  const initial = yield* load

  return {
    characters: initial.stats.characters,
    include: (messages: ModelRequest['messages']) => Effect.succeed(frame(initial, messages)),
    refresh: (messages: ModelRequest['messages']) =>
      Effect.map(load, (latest) => frame(latest, messages)),
  }
})
