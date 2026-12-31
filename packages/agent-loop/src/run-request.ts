import { ResponseId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { ReadAttachment } from './attachment-store.ts'
import { ContextExperiments } from './context-memory.ts'
import type { MemoryReader } from './context-memory.ts'
import type { InstructionLoader } from './directory-instructions.ts'
import { planCompaction, recallInstructions } from './history-compaction.ts'
import type { CompactionInput } from './history-compaction.ts'
import { appendHistory } from './history-lineage.ts'
import { latestInheritedCompaction } from './history-scan.ts'
import { joinInherited } from './message-batches.ts'
import type { ModelCapability, ModelRequest, ModelSettings } from './model-provider.ts'
import type { InheritedHistory } from './parent-threads.ts'
import { projectRequestInput, withheldThrough } from './request-attachments.ts'
import type { RequestInheritance } from './request-inheritance.ts'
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
import type { ModelContext } from './thread-projections.ts'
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

const planCompactions = (
  model: Option.Option<ModelCapability>,
  input: Omit<CompactionInput, 'model'>,
  context: ModelContext,
  inheritance: RequestInheritance | undefined,
  parent: InheritedHistory | undefined,
): ReadonlyArray<ThreadEventData> =>
  Option.match(model, {
    onNone: () => [],
    onSome: (capability) => {
      const plan = { ...input, model: capability }

      return inheritance
        ? inheritance.plan(parent, plan, context)
        : Option.toArray(planCompaction(plan, context))
    },
  })

const requestMessages = (
  model: Option.Option<ModelCapability>,
  events: ReadonlyArray<ThreadEvent>,
  context: ModelContext,
  inheritance: RequestInheritance | undefined,
  parent: InheritedHistory | undefined,
) => {
  const own = contextMessages(
    projectRequestInput(
      context,
      Option.getOrElse(model, () => ({ imageInput: false as const })),
      withheldThrough(events),
    ),
  )

  if (!inheritance) {
    return { messages: own, guided: false }
  }

  const { messages, guided } = inheritance.view(
    parent,
    context,
    events,
    latestInheritedCompaction(events),
  )

  return { messages: joinInherited(messages, own), guided }
}

const requestConfiguration = ({
  model,
  thinking,
  speed,
  systemPrompt,
  readOnlyTools,
  inherited,
  sideChat,
}: ModelSettings['Service']) => ({
  model,
  thinking,
  speed,
  systemPrompt,
  ...(readOnlyTools !== undefined && { readOnlyTools }),
  ...(sideChat && inherited && { cacheThread: inherited.from }),
})

const loadParent = (
  inheritance: RequestInheritance | undefined,
  history: ReadonlyArray<ThreadEvent>,
) => (inheritance ? inheritance.load(history) : Effect.succeed(undefined))

const parentToolOwner = (
  inheritance: RequestInheritance | undefined,
  parent: InheritedHistory | undefined,
) => (inheritance ? inheritance.toolOwner(parent) : Effect.succeed(undefined))

const observeParent = (
  inheritance: RequestInheritance | undefined,
  input: ReadonlyArray<PendingInput>,
  runId: RunId,
) => (inheritance && input.length > 0 ? inheritance.observe(runId) : Effect.succeed([]))

export const makeModelRequest = (
  store: ThreadStore['Service'],
  settings: ModelSettings['Service'],
  model: Option.Option<ModelCapability>,
  { select, fileOperations, hasRecall }: Effect.Success<ReturnType<typeof responseTools>>,
  readAttachment: ReadAttachment | undefined,
  accounts: AccountChoice,
  loadInstructions: InstructionLoader,
  readMemory?: MemoryReader['Service'],
  inheritance?: RequestInheritance,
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
    const parent = yield* loadParent(inheritance, history)

    const memory = yield* requestMemory(
      threadId,
      model,
      compactedForOverflow ? undefined : readMemory,
      hasRecall,
    )

    const admit = Effect.gen(function* () {
      const account = yield* initialAccount(history, opening, runId, accounts)

      const observed = yield* observeParent(inheritance, input, runId)

      const accepted = yield* appendInput(store, threadId, [
        ...input.map(({ inputId }) => ({ _tag: 'InputAccepted', inputId, runId }) as const),
        ...(account === undefined
          ? []
          : [{ _tag: 'ProviderAccountBound', runId, account } as const]),
        ...observed,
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

    const owner = yield* parentToolOwner(inheritance, parent)
    const selectAccess = yield* select(threadId, runId, planned, owner)

    const compactions = planCompactions(
      model,
      {
        events: planned,
        runId,
        systemPrompt: settings.systemPrompt,
        tools: selectAccess(memory.decisionAccess).tools,
        fileOperations,
        hasRecall,
        memoryCharacters: memory.characters,
        adaptiveCompaction,
        reason: overflow ? 'Overflow' : 'Trigger',
      },
      current,
      inheritance,
      parent,
    )

    if (overflow && !overflow.hadMemory && compactions.length === 0) {
      return yield* overflow.failure
    }

    const { accepted, events } = yield* Option.match(admitted, {
      onNone: () => admit,
      onSome: Effect.succeed,
    })

    const compacted = appendHistory(events, yield* store.appendBatch(threadId, compactions))

    const loaded = yield* loadInstructions(threadId, runId, compacted)

    const context =
      compacted === planned && loaded.length === 0
        ? current
        : modelContext(appendHistory(compacted, loaded))

    const { messages, guided } = requestMessages(model, compacted, context, inheritance, parent)

    const base = {
      ...requestConfiguration(settings),
      systemPrompt: settings.systemPrompt + recallInstructions(context, hasRecall, guided),
      threadId,
      runId,
      responseId: ResponseId.make(crypto.randomUUID()),
      firstAcceptedSequence: firstAcceptedSequence ?? acceptedSequence(accepted),
      account: runAccount(events, runId),
      readAttachment,
    } satisfies Omit<ModelRequest, 'messages' | 'tools'>

    const prepare = ({
      decisionAccess,
      context,
    }: Effect.Success<ReturnType<typeof memory.refresh>>) => {
      const { tools, pipeline } = selectAccess(decisionAccess)
      const request: ModelRequest = { ...base, ...context, tools }

      return { request, pipeline }
    }

    return {
      initial: prepare(yield* memory.include(messages, compactions.length > 0)),
      refresh: Effect.map(memory.refresh(messages), prepare),
    }
  })
