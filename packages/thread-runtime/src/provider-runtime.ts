import { BunServices } from '@effect/platform-bun'
import { modelRouterLayer } from '@harness/agent-loop/model-provider'
import { claudeLayer, makeClaudeLayers } from '@harness/provider-claude/provider-claude'
import { codexLayerBun } from '@harness/provider-codex/provider-codex'
import { Effect, Layer } from 'effect'

export const liveProviders = (cwd: string) =>
  modelRouterLayer([codexLayerBun, claudeLayer({ cwd }).pipe(Layer.provide(BunServices.layer))])

export const makeRunProviders = Effect.fnUntraced(function* (home: string) {
  const platform = yield* Layer.build(BunServices.layer)
  const claude = yield* makeClaudeLayers({ cwd: home }).pipe(Effect.provideContext(platform))

  return (cwd: string) => modelRouterLayer([codexLayerBun, claude(cwd)])
})
