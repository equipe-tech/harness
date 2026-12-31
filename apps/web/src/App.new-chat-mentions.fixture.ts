import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema, Stream, Struct, SubscriptionRef } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { appServices } from './app-mount.test-utils.ts'
import { App } from './App.ts'
import { workspaceHttp, workspaceProtocol, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { fixtureCheckout, fixtureChoices } from './workspace/components/NewChat.test-utils.ts'

const plan: ThreadSummary = {
  id: ThreadId.make('plan'),
  project: '/fixture',
  projectName: 'fixture',
  title: 'Release plan',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: 1,
}

const requests = workspaceRequests('GetProviderUsage', 'GetNewChat', 'GetProjectCheckout')

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      GetNewChat: () => Effect.succeed(fixtureChoices),
      GetProjectCheckout: () =>
        Effect.succeed({ ...fixtureCheckout, current: 'main', branches: ['main'] }),
    }),
  ),
)

const decodeChange = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct(Struct.pick(ThreadSummary.fields, ['title', 'status']))),
)

const live = Effect.runSync(SubscriptionRef.make<Workspace>({ threads: [plan], preview: false }))

document.addEventListener('thread', () => {
  const thread = { ...plan, ...decodeChange(document.body.dataset['thread']) }

  Effect.runSync(SubscriptionRef.set(live, { threads: [thread], preview: false }))
})

Effect.andThen(BrowserHost.mountEffect(App, { selected: null }, document.body), Effect.never).pipe(
  Effect.scoped,
  Effect.provide(
    appServices(
      client,
      workspaceProtocol(SubscriptionRef.changes(live), () => Stream.never),
    ),
  ),
  Effect.runFork,
)
