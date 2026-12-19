import { BunServices } from '@effect/platform-bun'
import { modelRouterLayer } from '@harness/agent-loop/model-provider'
import { claudeLayer, makeClaudeSessionPool } from '@harness/provider-claude/provider-claude'
import { codexLayerBun } from '@harness/provider-codex/provider-codex'
import { Layer } from 'effect'

export const liveProviders = (cwd: string, sessionPool = makeClaudeSessionPool()) =>
  modelRouterLayer([
    codexLayerBun,
    claudeLayer({ cwd, sessionPool }).pipe(Layer.provide(BunServices.layer)),
  ])

export const makeRunProviders = () => {
  const sessionPool = makeClaudeSessionPool()

  return (cwd: string) => liveProviders(cwd, sessionPool)
}
