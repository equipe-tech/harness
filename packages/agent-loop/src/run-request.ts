import { ResponseId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { ReadAttachment } from './attachment-store.ts'
import type { InstructionLoader } from './directory-instructions.ts'
import { planCompaction, recallInstructions } from './history-compaction.ts'
import { appendHistory } from './history-lineage.ts'
import type { FileOperations } from './history-summary.ts'
import type {
  ModelCapability,
  ModelRequest,
  ModelSettings,
  ProviderError,
} from './model-provider.ts'
import { projectRequestInput, withheldThrough } from './request-attachments.ts'
import type { AccountChoice } from './run-account.ts'
import {
  contextMessages,
  modelContext,
  requiredAccount,
  runAccount,
  withAcceptedInput,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import type { ThreadStore } from './thread-store.ts'

const firstAcceptedSequence = (batch: ReadonlyArray<ThreadEvent>) =>
  batch.find((event) => event._tag === 'InputAccepted')?.sequence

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
) =>
  Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    history: ReadonlyArray<ThreadEvent>,
    input: ReadonlyArray<PendingInput>,
    overflow?: ProviderError,
  ) {
    const planned = withAcceptedInput(history, input, runId)
    const current = modelContext(planned)
    const reason = overflow ? 'Overflow' : 'Trigger'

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
          reason,
        },
        current,
      ),
    )

    if (overflow && Option.isNone(compaction)) {
      return yield* overflow
    }

    const account = Option.isSome(runAccount(history, runId))
      ? undefined
      : (requiredAccount(planned, runId) ?? (yield* accounts.initial))

    const accepted = yield* store.appendBatch(threadId, [
      ...input.map(({ inputId }) => ({ _tag: 'InputAccepted', inputId, runId }) as const),
      ...(account === undefined ? [] : [{ _tag: 'ProviderAccountBound', runId, account } as const]),
    ])

    const events = appendHistory(history, accepted)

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
        runId,
      ),
    )

    const { preferredAccount: _preferred, ...configuration } = settings

    return {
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
  })
