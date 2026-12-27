import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema, Stream, Struct, SubscriptionRef } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { BrowserHost } from 'effect/ui/html'

import { App } from './App.ts'
import { workspaceHttp, workspaceProtocol, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { fixtureCheckout, fixtureChoices } from './workspace/components/NewChat.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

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
  Effect.provide([
    client,
    workspaceWatches(
      workspaceProtocol(SubscriptionRef.changes(live), () => Stream.never),
      { token: () => undefined, lock: () => undefined },
    ),
    RememberThread.toLayer(() => Effect.void),
    KeyValueStore.layerMemory,
  ]),
  Effect.runFork,
)
