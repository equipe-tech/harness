import { Effect, Option } from 'effect'

import type { ModelCapability, ModelProvider } from './model-provider.ts'
import type { QuotaLedger } from './quota-ledger.ts'

export type AccountChoice = {
  readonly select: Effect.Effect<string | undefined>
  readonly initial: Effect.Effect<string | undefined>
  readonly fallback: (tried: ReadonlySet<string>) => Effect.Effect<string | undefined>
}

export const makeAccountChoice = (
  provider: ModelProvider['Service'],
  quota: QuotaLedger['Service'],
  model: Option.Option<ModelCapability>,
  preferred: string | undefined,
): AccountChoice => {
  const candidates = Effect.gen(function* () {
    if (Option.isNone(model) || provider.accounts === undefined) {
      return { ordered: [], limited: new Set<string>() }
    }

    const name = model.value.provider

    const ids = yield* provider.accounts(model.value.id, { preferred }).pipe(
      Effect.map((accounts) =>
        accounts.filter((account) => account.provider === name).map(({ id }) => id),
      ),
      Effect.orElseSucceed(() => (preferred === undefined ? [] : [preferred])),
    )

    const ordered =
      preferred !== undefined && ids.includes(preferred)
        ? [preferred, ...ids.filter((id) => id !== preferred)]
        : ids

    const limited = yield* quota
      .limited(name, model.value.id)
      .pipe(Effect.orElseSucceed((): ReadonlySet<string> => new Set()))

    return { ordered, limited }
  })

  const pick = (exclude: ReadonlySet<string>) =>
    Effect.map(candidates, ({ ordered, limited }) => {
      const remaining = ordered.filter((id) => !exclude.has(id))

      return remaining.find((id) => !limited.has(id)) ?? remaining[0]
    })

  const select = pick(new Set())

  const deferred =
    preferred === undefined && Option.isSome(model)
      ? provider.bindAtLaunch?.(model.value.id)
      : undefined

  const initial = deferred
    ? Effect.flatMap(deferred, (bind) => (bind ? Effect.succeed(undefined) : select))
    : select

  return { select, initial, fallback: pick }
}
