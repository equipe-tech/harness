import { ResponseId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { ReadAttachment } from './attachment-store.ts'
import { ContextExperiments } from './context-memory.ts'
import type { MemoryReader } from './context-memory.ts'
import type { InstructionLoader } from './directory-instructions.ts'
import { planCompaction, recallInstructions } from './history-compaction.ts'
import { appendHistory } from './history-lineage.ts'
import type { ModelCapability, ModelRequest, ModelSettings } from './model-provider.ts'
import { projectRequestInput, withheldThrough } from './request-attachments.ts'
import { requestMemory } from './request-memory.ts'
import type { RequestStart } from './response-recovery.ts'
import type { responseTools } from './response-tools.ts'
import type { AccountChoice } from './run-account.ts'
import { appendInput } from './thread-input.ts'
import { readNotices } from './thread-notices.ts'
import {
  contextMessages,
  modelContext,
  requiredAccount,
  runAccount,
  withAcceptedInput,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import type { ThreadStore } from './thread-store.ts'

const acceptedSequence = (batch: ReadonlyArray<ThreadEvent>) =>
  batch.find((event) => event._tag === 'InputAccepted')?.sequence

const initialAccount = Effect.fnUntraced(function* (
  history: ReadonlyArray<ThreadEvent>,
  planned: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  accounts: AccountChoice,
) {
  return Option.isSome(runAccount(history, runId))
    ? undefined
    : (requiredAccount(planned, runId) ?? (yield* accounts.initial))
})

export const makeModelRequest = (
  store: ThreadStore['Service'],
  settings: ModelSettings['Service'],
  model: Option.Option<ModelCapability>,
  { select, fileOperations, hasRecall }: Effect.Success<ReturnType<typeof responseTools>>,
  readAttachment: ReadAttachment | undefined,
  accounts: AccountChoice,
  loadInstructions: InstructionLoader,
  readMemory?: MemoryReader['Service'],
) =>
  Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    history: ReadonlyArray<ThreadEvent>,
    input: ReadonlyArray<PendingInput>,
    { overflow, compactedForOverflow, firstAcceptedSequence }: RequestStart,
  ) {
    const opening = withAcceptedInput(history, input, runId)

    const { adaptiveCompaction } = yield* ContextExperiments

    const memory = yield* requestMemory(
      threadId,
      model,
      compactedForOverflow ? undefined : readMemory,
      hasRecall,
    )

    const admit = Effect.gen(function* () {
      const account = yield* initialAccount(history, opening, runId, accounts)

      const accepted = yield* appendInput(store, threadId, [
        ...input.map(({ inputId }) => ({ _tag: 'InputAccepted', inputId, runId }) as const),
        ...(account === undefined
          ? []
          : [{ _tag: 'ProviderAccountBound', runId, account } as const]),
      ])

      const read = overflow ? [] : yield* readNotices(store, threadId, runId, history)

      return { accepted, events: appendHistory(history, [...accepted, ...read]) }
    })

    const admitted = yield* Effect.when(admit, Effect.succeed(!overflow))

    const planned = Option.match(admitted, {
      onNone: () => opening,
      onSome: ({ events }) => events,
    })

    const current = modelContext(planned)

    const selected = yield* select(threadId, runId, planned)
    const { tools } = selected

    const compaction = Option.flatMap(model, (capability) =>
      planCompaction(
        {
          events: planned,
          runId,
          model: capability,
          systemPrompt: settings.systemPrompt,
          tools,
          fileOperations,
          hasRecall,
          memoryCharacters: memory.characters,
          adaptiveCompaction,
          reason: overflow ? 'Overflow' : 'Trigger',
        },
        current,
      ),
    )

    if (overflow && !overflow.hadMemory && Option.isNone(compaction)) {
      return yield* overflow.failure
    }

    const { accepted, events } = yield* Option.match(admitted, {
      onNone: () => admit,
      onSome: Effect.succeed,
    })

    const compacted = Option.isSome(compaction)
      ? appendHistory(events, [yield* store.append(threadId, compaction.value)])
      : events

    const loaded = yield* loadInstructions(threadId, runId, compacted)

    const context =
      compacted === events && loaded.length === 0
        ? current
        : modelContext(appendHistory(compacted, loaded))

    const messages = contextMessages(
      projectRequestInput(
        context,
        Option.getOrElse(model, () => ({ imageInput: false as const })),
        withheldThrough(events),
      ),
    )

    const { preferredAccount: _preferred, ...configuration } = settings

    const base = {
      ...configuration,
      systemPrompt: settings.systemPrompt + recallInstructions(context, hasRecall),
      threadId,
      runId,
      responseId: ResponseId.make(crypto.randomUUID()),
      firstAcceptedSequence: firstAcceptedSequence ?? acceptedSequence(accepted),
      account: runAccount(events, runId),
      messages,
      readAttachment,
      tools,
    } satisfies ModelRequest

    const request: ModelRequest = {
      ...base,
      ...(yield* memory.include(messages, Option.isSome(compaction))),
    }

    const refresh = memory
      .refresh(messages)
      .pipe(Effect.map((latest): ModelRequest => ({ ...base, ...latest })))

    return { request, refresh, pipeline: selected.pipeline }
  })
