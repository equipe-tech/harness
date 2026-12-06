import { BunServices } from '@effect/platform-bun'
import { modelRouterLayer } from '@harness/agent-loop/model-provider'
import { claudeLayer } from '@harness/provider-claude/provider-claude'
import { ChatGptAuth } from '@harness/provider-codex/chatgpt-auth'
import { codexLayerBun } from '@harness/provider-codex/provider-codex'
import { Effect, Layer } from 'effect'

export const liveProviders = (cwd: string) =>
  modelRouterLayer([codexLayerBun, claudeLayer({ cwd }).pipe(Layer.provide(BunServices.layer))])

export const currentCodexAccount = Effect.flatMap(ChatGptAuth, ({ status }) => status).pipe(
  Effect.map((status) => (status._tag === 'SignedIn' ? status.accountId : undefined)),
  Effect.provide(ChatGptAuth.layerBun),
  Effect.orElseSucceed(() => undefined),
)
