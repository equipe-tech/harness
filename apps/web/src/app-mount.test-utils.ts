import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import type { HttpClient } from 'effect/http'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { HtmlPlay } from 'effect/ui/html/testing'

import { App } from './App.ts'
import type { workspaceProtocol } from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

export const appServices = (
  client: Layer.Layer<HttpClient.HttpClient>,
  protocol: ReturnType<typeof workspaceProtocol>,
) =>
  Layer.mergeAll(
    client,
    workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
    RememberThread.toLayer(() => Effect.void),
    KeyValueStore.layerMemory,
  )

export const mountApp = (
  client: Layer.Layer<HttpClient.HttpClient>,
  protocol: ReturnType<typeof workspaceProtocol>,
  selected: ThreadId,
) => HtmlPlay.make(App.pipe(Component.provide(appServices(client, protocol))), { selected })
