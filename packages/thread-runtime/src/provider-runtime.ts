import { BunServices } from '@effect/platform-bun'
import { modelRouterLayer } from '@harness/agent-loop/model-provider'
import { claudeLayer } from '@harness/provider-claude/provider-claude'
import { codexLayerBun } from '@harness/provider-codex/provider-codex'
import { Layer } from 'effect'

export const liveProviders = (cwd: string) =>
  modelRouterLayer([codexLayerBun, claudeLayer({ cwd }).pipe(Layer.provide(BunServices.layer))])
