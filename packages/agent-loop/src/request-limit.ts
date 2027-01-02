import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ProviderName } from '@harness/contracts/provider-account'
import type { TeamLimitPause } from '@harness/contracts/team-limit'
import { Context, Effect, Option } from 'effect'

import { ProviderError } from './model-provider.ts'
import type { ModelCapability, ModelRequest } from './model-provider.ts'
import type { AccountChoice } from './run-account.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

type LimitedModel = { readonly provider: ProviderName; readonly model: string }

export type LimitedRequest = LimitedModel & {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly account: Effect.Effect<string | undefined>
}

export type LimitedAccount = LimitedModel & { readonly account: string }

export class RequestLimit extends Context.Reference<
  (request: LimitedRequest) => Effect.Effect<TeamLimitPause | undefined>
>('@harness/agent-loop/RequestLimit', {
  defaultValue: () => () => Effect.undefined,
}) {}

export type LimitRefusal = (
  request: ModelRequest,
) => Effect.Effect<ProviderError | undefined, ThreadStoreError>

export const limitRefusal = (
  limit: (typeof RequestLimit)['Service'],
  store: ThreadStore['Service'],
  model: Option.Option<ModelCapability>,
  { select }: AccountChoice,
): LimitRefusal =>
  Effect.fnUntraced(function* ({ threadId, runId, model: id, account }: ModelRequest) {
    if (Option.isNone(model)) {
      return undefined
    }

    const reached = yield* limit({
      threadId,
      runId,
      provider: model.value.provider,
      model: id,
      account: Option.isSome(account) ? Effect.succeed(account.value) : select,
    })

    if (!reached) {
      return undefined
    }

    if (Option.isNone(account)) {
      yield* store.append(threadId, {
        _tag: 'ProviderAccountBound',
        runId,
        account: reached.account,
      })
    }

    return new ProviderError({
      reason: 'UsageLimitReached',
      message: `The plan reached the limit of ${reached.percent}% that the user set for this team.`,
      teamLimit: reached,
    })
  })
