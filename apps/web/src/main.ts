import { Effect, Layer, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { KeyValueStore } from 'effect/persistence'
import { Socket } from 'effect/socket'
import { BrowserHost } from 'effect/ui/html'

import { openAccess } from './Access.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { mountDesktop } from './desktop-environments.ts'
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
import { loadRoomDrafts } from './workspace/saved-room-drafts.ts'
import { desktopNodes } from './workspace/services/DesktopConnection.ts'
import { workspaceConnection } from './workspace/services/EnvironmentConnection.ts'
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

  const selected = threadOfUrl(location.href)

  const connection = workspaceConnection(access.target, access.lock, access.redirect).pipe(
    Layer.provide([FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal]),
  )

  const storage = KeyValueStore.layerStorage(() => access.storage)

  Effect.gen(function* () {
    const initialPreferences = yield* loadPreferences
    const nodes = desktopNodes()

    applyTheme(document.documentElement, initialPreferences)

    yield* Stream.merge(
      Stream.fromEventListener(matchMedia(systemMotion), 'change'),
      Stream.fromEventListener(matchMedia(systemDark), 'change'),
    ).pipe(
      Stream.runForEach(() => Effect.sync(() => applyWindow(document.documentElement))),
      Effect.forkScoped,
    )

    const root = nodes
      ? yield* mountDesktop(container, nodes, access.signal)
      : yield* BrowserHost.mountEffect(
          App,
          {
            selected,
            initialFocus: pageInView(),
            initialPreferences,
            initialDrafts: yield* loadSavedDrafts,
            initialRoomDrafts: yield* loadRoomDrafts,
            initialNewChatDraft: yield* loadNewChatDraft,
            initialGroupDrafts: yield* loadGroupDrafts,
            initialLayout: yield* loadShellLayout,
          },
          container,
        )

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
      connection,
      completionSoundLayer(() => new Audio()),
      rememberThread,
      threadHistory,
      storage,
    ]),
    Effect.provideService(BrowserAccessSignal, access.signal),
    (app) => Effect.runFork(app, { signal: access.signal }),
  )
}
