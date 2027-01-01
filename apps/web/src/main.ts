import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { KeyValueStore } from 'effect/persistence'
import { Socket } from 'effect/socket'
import { BrowserHost } from 'effect/ui/html'

import { openAccess } from './Access.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { desktopDrafts } from './desktop-drafts.ts'
import { pairBrowser } from './Pairing.ts'
import { BrowserAccessSignal } from './queries/GetRecentThread.ts'
import { loadBackgroundImage } from './settings/background-image.ts'
import { completionSoundLayer } from './settings/completion-sound.ts'
import { applyTheme, loadPreferences } from './settings/preferences.ts'
import { pageInView } from './settings/system-notifications.ts'
import { applyWindow, systemDark, systemMotion } from './settings/window-appearance.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { keepRowFocus } from './workspace/row-focus.ts'
import { loadGroupDrafts, loadNewChatDraft, loadSavedDrafts } from './workspace/saved-drafts.ts'
import { loadParticipantDrafts } from './workspace/saved-participant-drafts.ts'
import { loadRoomDrafts } from './workspace/saved-room-drafts.ts'
import { openedSocketLayer } from './workspace/services/opened-socket.ts'
import { workspaceRecoveryReports } from './workspace/services/workspace-recovery.ts'
import { workspaceSocketProtocol, workspaceWatches } from './workspace/services/WorkspaceClient.ts'
import { loadShellLayout } from './workspace/shell-layout.ts'
import { ThreadHistory, threadHistoryChange, threadOfUrl } from './workspace/thread-history.ts'
import { keepTouchDrag } from './workspace/touch-drag.ts'

const rememberThread = RememberThread.toLayer((request) =>
  Effect.sync(() => {
    const { replace, push } = threadHistoryChange(location.href, request)

    if (replace !== null) {
      history.replaceState(null, '', replace)
    }

    if (push !== null) {
      history.pushState(null, '', push)
    }
  }),
)

const threadHistory = Layer.succeed(
  ThreadHistory,
  Stream.map(Stream.fromEventListener(window, 'popstate'), () => threadOfUrl(location.href)),
)

const animationFrame = Effect.callback<void>((resume) => {
  const frame = requestAnimationFrame(() => resume(Effect.void))

  return Effect.sync(() => cancelAnimationFrame(frame))
})

const container = document.getElementById('app')
const pairing = document.getElementById('pairing')

if (pairing) {
  pairBrowser(pairing)
}

if (container) {
  const access = openAccess()
  const token = access.token()

  access.signal.addEventListener(
    'abort',
    () => {
      container.hidden = true
      container.inert = true
    },
    { once: true },
  )

  keepRowFocus(container)

  keepTouchDrag(container)

  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      (token === undefined
        ? client
        : HttpClient.mapRequest(client, HttpClientRequest.bearerToken(token))
      ).pipe(
        HttpClient.tap((response) =>
          response.status === 401 ? Effect.sync(access.lock) : Effect.void,
        ),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const selected = threadOfUrl(location.href)

  const socketUrl = new URL(workspaceSocketPath, location.origin)

  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:'

  const socket = workspaceSocketProtocol.pipe(
    Layer.provide(
      openedSocketLayer(socketUrl.href).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
    ),
  )

  const storage = KeyValueStore.layerStorage(() => access.storage)

  Effect.gen(function* () {
    const initialPreferences = yield* loadPreferences
    const initialDrafts = yield* loadSavedDrafts
    const initialRoomDrafts = yield* loadRoomDrafts
    const initialParticipantDrafts = yield* loadParticipantDrafts
    const initialNewChatDraft = yield* loadNewChatDraft
    const initialGroupDrafts = yield* loadGroupDrafts
    const initialLayout = yield* loadShellLayout

    applyTheme(document.documentElement, initialPreferences)

    yield* Stream.merge(
      Stream.fromEventListener(matchMedia(systemMotion), 'change'),
      Stream.fromEventListener(matchMedia(systemDark), 'change'),
    ).pipe(
      Stream.runForEach(() => Effect.sync(() => applyWindow(document.documentElement))),
      Effect.forkScoped,
    )

    const drafts = desktopDrafts()

    const root = yield* BrowserHost.mountEffect(
      App,
      {
        selected,
        initialFocus: pageInView(),
        initialPreferences,
        initialDrafts,
        initialRoomDrafts,
        initialParticipantDrafts,
        initialNewChatDraft,
        initialGroupDrafts,
        initialLayout,
      },
      container,
      { onEmit: drafts.settled },
    )

    drafts.listen(root, access.signal)

    yield* Effect.andThen(animationFrame, animationFrame)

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
      completionSoundLayer(() => new Audio()),
      rememberThread,
      threadHistory,
      storage,
      workspaceRecoveryReports(token).pipe(Layer.provide(FetchHttpClient.layer)),
      workspaceWatches(socket, access),
    ]),
    Effect.provideService(BrowserAccessSignal, access.signal),
    (app) => Effect.runFork(app, { signal: access.signal }),
  )
}
