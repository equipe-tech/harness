import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { KeyValueStore } from 'effect/persistence'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Socket } from 'effect/socket'
import { BrowserHost } from 'effect/ui/html'

import { accessToken, lockAccess } from './Access.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { pairBrowser } from './Pairing.ts'
import { loadBackgroundImage } from './settings/background-image.ts'
import { applyTheme, loadPreferences } from './settings/preferences.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadSavedDrafts } from './workspace/saved-drafts.ts'
import { WorkspaceWatch, workspaceWatches } from './workspace/services/WorkspaceClient.ts'
import { ThreadHistory, threadEntry, threadOfUrl } from './workspace/thread-history.ts'

const rememberThread = RememberThread.toLayer(({ id, replace }) =>
  Effect.sync(() => {
    const entry = threadEntry(location.href, id)

    if (entry !== null && replace === true) {
      history.replaceState(null, '', entry)
    } else if (entry !== null) {
      history.pushState(null, '', entry)
    }
  }),
)

const threadHistory = Layer.succeed(
  ThreadHistory,
  Stream.map(Stream.fromEventListener(window, 'popstate'), () => threadOfUrl(location.href)),
)

const workspaceFrame = Effect.callback<void>((resume) => {
  const frame = requestAnimationFrame(() => resume(Effect.void))

  return Effect.sync(() => cancelAnimationFrame(frame))
})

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

  const selected = threadOfUrl(location.href)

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
    const initialDrafts = yield* loadSavedDrafts
    const firstWorkspace = yield* Deferred.make<void>()

    applyTheme(document.documentElement, initialPreferences.theme)

    const root = yield* BrowserHost.mountEffect(
      App,
      { selected, initialPreferences, initialDrafts },
      container,
    ).pipe(
      Effect.updateService(WorkspaceWatch, (watch) =>
        Stream.onFirst(watch, () => Deferred.succeed(firstWorkspace, undefined)),
      ),
    )

    yield* Deferred.await(firstWorkspace)

    yield* workspaceFrame

    if (root.model()?.backgroundImage === null) {
      const image = yield* loadBackgroundImage

      if (image !== null && root.model()?.backgroundImage === null) {
        root.send(AppMessage.ChangedBackgroundImage({ image }))
      }
    }

    return yield* Effect.never
  }).pipe(
    Effect.scoped,
    Effect.provide([
      http,
      rememberThread,
      threadHistory,
      preferences,
      workspaceWatches(socket, { token: accessToken, lock: lockAccess }),
    ]),
    Effect.runFork,
  )
}
