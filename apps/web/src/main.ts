import { ThreadId } from '@harness/contracts/ids'
import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { KeyValueStore } from 'effect/persistence'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'
import { BrowserHost } from 'effect/ui/html'

import { accessToken, lockAccess } from './Access.ts'
import { App } from './App.ts'
import { pairBrowser } from './Pairing.ts'
import { loadBackgroundImage } from './settings/background-image.ts'
import { applyTheme, loadPreferences } from './settings/preferences.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const rememberThread = RememberThread.toLayer(({ id }) =>
  Effect.sync(() => {
    const url = new URL(location.href)

    url.searchParams.set('thread', id)

    history.replaceState(null, '', url)
  }),
)

const container = document.getElementById('app')
const pairing = document.getElementById('pairing')

if (pairing) {
  pairBrowser(pairing)
}

if (container) {
  const token = accessToken()

  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      (token === undefined
        ? client
        : HttpClient.mapRequest(client, HttpClientRequest.bearerToken(token))
      ).pipe(
        HttpClient.tap((response) =>
          response.status === 401 ? Effect.sync(lockAccess) : Effect.void,
        ),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const query = new URLSearchParams(location.search)
  const selected = Option.getOrNull(Schema.decodeUnknownOption(ThreadId)(query.get('thread')))

  const socketUrl = new URL(workspaceSocketPath, location.origin)

  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:'

  const socket = RpcClient.layerProtocolSocket().pipe(
    Layer.provide([
      RpcSerialization.layerJson,
      Socket.layerWebSocket(socketUrl.href).pipe(
        Layer.provide(Socket.layerWebSocketConstructorGlobal),
      ),
    ]),
  )

  const preferences = KeyValueStore.layerStorage(() => localStorage)

  Effect.gen(function* () {
    const initialPreferences = yield* loadPreferences
    const initialBackground = yield* loadBackgroundImage

    applyTheme(document.documentElement, initialPreferences.theme)

    return yield* BrowserHost.mount(
      App,
      { selected, initialPreferences, initialBackground },
      container,
    ).pipe(
      Layer.provide([
        http,
        rememberThread,
        preferences,
        workspaceWatches(socket, { token: accessToken, lock: lockAccess }),
      ]),
      Layer.launch,
    )
  }).pipe(Effect.provide(preferences), Effect.runFork)
}
