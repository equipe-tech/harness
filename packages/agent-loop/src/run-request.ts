import { ResponseId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { InstructionFile, ThreadEvent } from '@harness/contracts/thread-event'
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
import type { AccountChoice } from './run-account.ts'
import type { Run } from './thread-control.ts'
import {
  activeRun,
  pendingInput,
  contextMessages,
  modelContext,
  requiredAccount,
  runAccount,
  withAcceptedInput,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import type { ThreadStore } from './thread-store.ts'
import type { FileOperations } from './tool-registry.ts'

const firstAcceptedSequence = (batch: ReadonlyArray<ThreadEvent>) =>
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

const prepareInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  accounts: AccountChoice,
  loadInstructions: InstructionLoader,
  threadId: ThreadId,
  runId: RunId,
  history: ReadonlyArray<ThreadEvent>,
  input: ReadonlyArray<PendingInput>,
  { fresh, overflow }: RequestStart,
) {
  const planned = withAcceptedInput(history, input, runId)

  const owned = yield* store.owned(threadId)
  const continuing = input.length > 0 && !fresh
  const write = owned && !continuing ? store.stage : store.appendBatch

  const accept = Effect.gen(function* () {
    const account = yield* initialAccount(history, planned, runId, accounts)

    return yield* write(
      threadId,
      [
        ...input.map(({ inputId }) => ({ _tag: 'InputAccepted', inputId, runId }) as const),
        ...(account === undefined
          ? []
          : [{ _tag: 'ProviderAccountBound', runId, account } as const]),
      ],
      undefined,
      continuing ? runId : undefined,
    )
  })

  const early = owned && !overflow ? yield* accept : undefined

  if (owned) {
    yield* store.flushForLaunch(threadId)
  }

  const lookup = early ? loadInstructions.lookup(threadId, planned) : undefined

  const accepted = (early ? Effect.succeed(early) : accept).pipe(
    Effect.map((saved) => (continuing && !saved.length ? undefined : saved)),
  )

  const instructions = (
    events: ReadonlyArray<ThreadEvent>,
    compacted: ReadonlyArray<ThreadEvent>,
    files: ReadonlyArray<InstructionFile>,
  ) =>
    loadInstructions(
      threadId,
      runId,
      compacted,
      owned,
      early && compacted === events ? files : undefined,
    )

  const withAccount = (batch: ReadonlyArray<ThreadEvent>) =>
    early && batch.length === input.length && batch.at(-1)?.sequence === planned.at(-1)?.sequence
      ? planned
      : appendHistory(history, batch)

  return { planned, accepted, lookup, instructions, withAccount }
})

const prepareContext = (
  memory: ReturnType<typeof requestMemory>,
  lookup: ReturnType<InstructionLoader['lookup']>,
) =>
  lookup
    ? Effect.all([memory, lookup], { concurrency: 2 })
    : Effect.map(memory, (ready) => [ready, []] as const)

export const makeModelRequest = (
  store: ThreadStore['Service'],
  settings: ModelSettings['Service'],
  model: Option.Option<ModelCapability>,
  {
    tools,
    fileOperations,
    hasRecall,
  }: {
    readonly tools: ModelRequest['tools']
    readonly fileOperations: FileOperations
    readonly hasRecall: boolean
  },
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
    start: RequestStart,
  ) {
    const { overflow, compactedForOverflow } = start

    const acceptance = yield* prepareInput(
      store,
      accounts,
      loadInstructions,
      threadId,
      runId,
      history,
      input,
      start,
    )

    const { planned } = acceptance
    const current = modelContext(planned)
    const reason = overflow ? 'Overflow' : 'Trigger'

    const experiments = yield* ContextExperiments

    const read = requestMemory(
      store,
      threadId,
      model,
      current,
      planned,
      compactedForOverflow ? undefined : readMemory,
      hasRecall,
      experiments.reinsertHistory,
    )

    const [memory, files] = yield* prepareContext(read, acceptance.lookup)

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
          adaptiveCompaction: experiments.adaptiveCompaction,
          reason,
        },
        current,
      ),
    )

    if (overflow && !overflow.hadMemory && Option.isNone(compaction)) {
      return yield* overflow.failure
    }

    const accepted = yield* acceptance.accepted

    if (!accepted) {
      return
    }

    const events = acceptance.withAccount(accepted)

    const compacted = Option.isSome(compaction)
      ? appendHistory(events, [yield* store.append(threadId, compaction.value)])
      : events

    const loaded = yield* acceptance.instructions(events, compacted, files)

    const context =
      compacted === events && loaded.length === 0
        ? current
        : modelContext(appendHistory(compacted, loaded))

    const messages = contextMessages(
      projectRequestInput(
        context,
        Option.getOrElse(model, () => ({ imageInput: false as const })),
        withheldThrough(events),
        runId,
      ),
    )

    const { preferredAccount: _preferred, ...configuration } = settings

    const base = {
      ...configuration,
      systemPrompt: settings.systemPrompt + recallInstructions(context, hasRecall),
      threadId,
      runId,
      responseId: ResponseId.make(crypto.randomUUID()),
      firstAcceptedSequence: firstAcceptedSequence(accepted),
      account: runAccount(events, runId),
      messages,
      readAttachment,
      tools,
    } satisfies ModelRequest

    const cut = Option.getOrUndefined(compaction)
    const request: ModelRequest = { ...base, ...(yield* memory.include(messages, context, cut)) }

    return request
  })

export const validateRequest = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  prepareRequest: ReturnType<typeof makeModelRequest>,
  threadId: ThreadId,
  run: Run,
  history: ReadonlyArray<ThreadEvent>,
  input: ReadonlyArray<PendingInput>,
  requestStart: RequestStart,
) {
  const { overflow: _overflow, fresh: _fresh, ...attempt } = requestStart

  const prepare = (
    events: ReadonlyArray<ThreadEvent>,
    inputs: ReadonlyArray<PendingInput>,
    start: RequestStart,
  ) => prepareRequest(threadId, run.id, events, inputs, start)

  const initial = yield* prepare(history, input, requestStart)

  if (!initial) {
    return
  }

  const rebuild = Effect.gen(function* () {
    let request: ModelRequest

    do {
      history = yield* store.readForRun(threadId, undefined, 'Revalidate')

      if (!Option.contains(activeRun(history), run.id)) {
        return
      }

      const accepted = history.find(
        (event) =>
          event._tag === 'InputAccepted' &&
          event.runId === run.id &&
          input.some(({ inputId }) => event.inputId === inputId),
      )

      const interrupts = pendingInput(history).filter(({ delivery }) => delivery === 'Interrupt')
      const next = yield* prepare(history, interrupts, attempt)

      if (!next) {
        return
      }

      request = {
        ...next,
        responseId: initial.responseId,
        firstAcceptedSequence: accepted?.sequence ?? next.firstAcceptedSequence,
      }
    } while (yield* store.settle(threadId))

    return { request, history }
  })

  return { history, request: initial, rebuild }
})
