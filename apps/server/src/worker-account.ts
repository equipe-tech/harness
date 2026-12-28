import { ModelProvider } from '@harness/agent-loop/model-provider'
import { isWorker } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import type { ThreadLookup } from './thread-lookup.ts'

export const workerAccount = Effect.fnUntraced(function* (
  stored: ThreadLookup,
  thread: Pick<SavedThread, 'coordinator' | 'sideChat' | 'model'>,
  account: string | undefined,
) {
  if (account === undefined || thread.coordinator === null || !isWorker(thread)) {
    return account
  }

  const coordinator = yield* stored(thread.coordinator)
  const { models } = yield* ModelProvider
  const providerOf = (model: string) => models.find(({ id }) => id === model)?.provider

  return Option.isSome(coordinator) &&
    providerOf(coordinator.value.model) === providerOf(thread.model)
    ? account
    : undefined
})
