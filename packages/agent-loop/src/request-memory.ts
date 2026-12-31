import type { ThreadId } from '@harness/contracts/ids'
import { Duration, Effect, Option } from 'effect'

import { approvedContext, MemoryReader, workerDecisions } from './context-memory.ts'
import type { VisibleMemory } from './context-memory.ts'
import { compactionWindow } from './history-compaction.ts'
import { withMemoryNotes } from './message-batches.ts'
import { ProviderError } from './model-provider.ts'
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
      (!memory.decisionAccess && !memory.entries.length && memory.history === 'Private')
    ) {
      return memory
    }

    return (yield* rebuildsToolHistory(model)) ? memory : undefined
  })
})

type Snapshot = {
  readonly visible: VisibleMemory | undefined
  readonly approved: ReturnType<typeof approvedContext>
}

const sameAccess = (a: VisibleMemory['decisionAccess'], b: VisibleMemory['decisionAccess']) =>
  a?.project === b?.project && a?.version === b?.version

const authorizeSnapshot = (snapshot: Snapshot, current: Effect.Effect<Snapshot>) =>
  Effect.flatMap(current, ({ visible, approved }) =>
    visible?.workerScope === snapshot.visible?.workerScope &&
    sameAccess(visible?.decisionAccess, snapshot.visible?.decisionAccess) &&
    approved?.text === snapshot.approved?.text
      ? Effect.void
      : Effect.fail(
          new ProviderError({
            reason: 'ProviderFailed',
            message: 'Project guidance changed before dispatch. Rebuild the request.',
            retryAfter: Duration.zero,
          }),
        ),
  )

export const requestMemory = Effect.fnUntraced(function* (
  thread: ThreadId,
  model: Option.Option<ModelCapability>,
  read: MemoryReader['Service'] | undefined,
  hasRecall: boolean,
) {
  const window = Option.isSome(model) ? compactionWindow(model.value) : 32_000

  const current = Effect.map(read ? read(thread) : Effect.succeed(undefined), (visible) => ({
    visible,
    approved: approvedContext(visible, window, hasRecall),
  }))

  const initial = yield* current
  const incremental = Option.exists(model, ({ provider }) => provider === 'Claude')

  const project = (snapshot: Snapshot, messages: ModelRequest['messages']) => {
    const { visible, approved } = snapshot
    const decisionAccess = visible?.decisionAccess
    const decisions = incremental && workerDecisions(visible, approved?.decisions ?? 0)

    return {
      decisionAccess,
      context: {
        ...frame(approved, messages),
        ...(decisions && { workerDecisions: decisions }),
        ...((decisionAccess || visible?.workerScope) && {
          authorize: authorizeSnapshot(snapshot, current),
        }),
      },
    }
  }

  const refresh = (messages: ModelRequest['messages']) =>
    Effect.map(current, (latest) => project(latest, messages))

  return {
    decisionAccess: initial.visible?.decisionAccess,
    characters: initial.approved?.characters ?? 0,
    include: (messages: ModelRequest['messages'], compacted: boolean) =>
      compacted ? refresh(messages) : Effect.succeed(project(initial, messages)),
    refresh,
  }
})
