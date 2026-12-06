import { ResponseId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { ReadAttachment } from './attachment-store.ts'
import { planCompaction } from './history-compaction.ts'
import type { FileOperations } from './history-summary.ts'
import type {
  ModelCapability,
  ModelRequest,
  ModelSettings,
  ProviderError,
} from './model-provider.ts'
import { projectRequestAttachments, withheldThrough } from './request-attachments.ts'
import {
  contextMessages,
  modelContext,
  runAccount,
  withAcceptedInput,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import type { ThreadStore } from './thread-store.ts'

export const makeModelRequest = (
  store: ThreadStore['Service'],
  settings: ModelSettings['Service'],
  model: Option.Option<ModelCapability>,
  fileOperations: FileOperations,
  readAttachment: ReadAttachment | undefined,
) =>
  Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    history: ReadonlyArray<ThreadEvent>,
    input: ReadonlyArray<PendingInput>,
    tools: ModelRequest['tools'],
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
          reason,
        },
        current,
      ),
    )

    if (overflow && Option.isNone(compaction)) {
      return yield* overflow
    }

    const accepted = yield* Effect.forEach(input, ({ inputId }) =>
      store.append(threadId, { _tag: 'InputAccepted', inputId, runId }),
    )

    const required = input.find(({ account }) => account !== undefined)?.account

    const binding =
      required !== undefined && Option.isNone(runAccount(history, runId))
        ? [
            yield* store.append(threadId, {
              _tag: 'ProviderAccountBound',
              runId,
              account: required,
            }),
          ]
        : []

    const events = [...history, ...accepted, ...binding]

    const context = Option.isSome(compaction)
      ? modelContext([...events, yield* store.append(threadId, compaction.value)])
      : current

    const messages = contextMessages(
      projectRequestAttachments(
        context,
        Option.getOrElse(model, () => ({ imageInput: false as const })),
        withheldThrough(events),
      ),
    )

    return {
      ...settings,
      threadId,
      runId,
      responseId: ResponseId.make(crypto.randomUUID()),
      account: runAccount(events, runId),
      messages,
      readAttachment,
      tools,
    } satisfies ModelRequest
  })
