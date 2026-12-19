import { BunServices } from '@effect/platform-bun'
import { modelRouterLayer } from '@harness/agent-loop/model-provider'
import { makeClaudeLayers, makeClaudeSessionPool } from '@harness/provider-claude/provider-claude'
import { codexLayerBun } from '@harness/provider-codex/provider-codex'
import { Effect, Layer } from 'effect'

export const makeRunProviders = Effect.fnUntraced(function* (home: string) {
  const platform = yield* Layer.build(BunServices.layer)
  const claude = yield* makeClaudeLayers({ cwd: home }).pipe(Effect.provideContext(platform))

  const forPool = (pool?: ReturnType<typeof makeClaudeSessionPool>) => (cwd: string) =>
    modelRouterLayer([codexLayerBun, claude(cwd, pool)])

  return { providers: forPool(), naming: forPool(makeClaudeSessionPool()) }
})
