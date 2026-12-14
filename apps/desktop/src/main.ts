import { Config, Effect, Schema } from 'effect'
import { app, BrowserWindow, dialog, shell } from 'electron'

import { destination, pairingUrl, previewFrame } from './navigation.ts'
import { desktopMessages, launchRuntime } from './packaged-runtime.ts'
import { watchWorkspace } from './smoke.ts'
import { startUpdates } from './update.ts'
import { bindWorkspace } from './workspace-proxy.ts'

const readConnection = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ link: Schema.String, socket: Schema.NonEmptyString, owned: Schema.Boolean }),
  ),
)

type Workspace = {
  readonly origin: string
  readonly socket: string
  readonly owned: boolean
  readonly close: () => void
}

const permitted = (permission: string) =>
  permission === 'notifications' || permission === 'clipboard-sanitized-write'

const smoke =
  app.isPackaged &&
  Effect.runSync(Config.String('HARNESS_DESKTOP_SMOKE').pipe(Config.withDefault('0'))) === '1'

let runtime: ReturnType<typeof launchRuntime> | undefined
let closing = false
let smokePassed = false
let startup: ReturnType<typeof setTimeout> | undefined

const shutdown = async (failure: boolean) => {
  if (closing) {
    return
  }

  closing = true

  clearTimeout(startup)

  const clean = await runtime?.stop()

  if (failure || clean === false || (smoke && !smokePassed)) {
    if (!smoke) {
      dialog.showErrorBox(
        'Harness',
        'Could not open the local workspace. Check the server and restart Harness.',
      )
    }

    app.exit(1)

    return
  }

  app.off('will-quit', waitForServer)

  app.quit()
}

function waitForServer(event: Electron.Event) {
  event.preventDefault()

  void shutdown(false)
}

const fail = () => void shutdown(true)

const request = () => {
  if (runtime) {
    runtime.request()
  } else {
    process.stdout.write('connect\n')
  }
}

const openWindow = () => {
  const window = new BrowserWindow({
    title: 'Harness',
    width: 1280,
    height: 840,
    minWidth: 480,
    minHeight: 400,
    show: false,
    ...(process.platform === 'darwin' && {
      titleBarStyle: 'hidden',
      titleBarOverlay: true,
      trafficLightPosition: { x: 18, y: 18 },
    }),
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })

  const contents = window.webContents
  let active: Workspace | undefined

  const navigated = () => {
    if (smoke || closing || window.isDestroyed()) {
      return
    }

    clearTimeout(startup)
  }

  if (app.isPackaged) {
    startUpdates(window, smoke)
  }

  contents.once('render-process-gone', fail)

  if (smoke) {
    watchWorkspace(
      window,
      () => {
        smokePassed = true

        window.close()
      },
      fail,
    )
  }

  const targetOf = (url: string) =>
    active === undefined ? 'Blocked' : destination(active.origin, url)

  const trusted = (url: string) => targetOf(url) === 'Workspace'

  window.once('closed', () => active?.close())

  contents.session.setPermissionCheckHandler(
    (_sender, permission, origin) => trusted(origin) && permitted(permission),
  )

  contents.session.setPermissionRequestHandler((_sender, permission, reply, details) =>
    reply(details.isMainFrame && trusted(details.requestingUrl) && permitted(permission)),
  )

  contents.on('will-frame-navigate', (event) => {
    const allowed = event.isMainFrame
      ? trusted(event.url)
      : active !== undefined &&
        event.frame?.parent === contents.mainFrame &&
        event.initiator === contents.mainFrame &&
        previewFrame(active.origin, event.url)

    if (!allowed) {
      event.preventDefault()
    }
  })

  contents.on('will-redirect', (event) => {
    if (!trusted(event.url)) {
      event.preventDefault()
    }
  })

  contents.setWindowOpenHandler(({ url }) => {
    const target = targetOf(url)

    if (target !== 'Blocked') {
      const opening = target === 'Workspace' ? window.loadURL(url) : shell.openExternal(url)

      void opening.catch(() => dialog.showErrorBox('Harness', 'Could not open the link.'))
    }

    return { action: 'deny' }
  })

  app.on('second-instance', () => {
    if (closing || window.isDestroyed()) {
      return
    }

    if (window.isMinimized()) {
      window.restore()
    }

    window.show()

    if (active && !active.owned) {
      request()
    }
  })

  window.once('ready-to-show', () => window.show())

  return async (line: string) => {
    const connection = readConnection(line)
    const link = pairingUrl(connection.link)

    if (!link) {
      throw new Error('Invalid desktop pairing link')
    }

    const { origin } = link
    const { socket, owned } = connection

    if (
      active?.socket === socket &&
      active.origin === origin &&
      contents.getURL() !== `${origin}/locked`
    ) {
      return
    }

    const close = await bindWorkspace(contents.session, link, socket)

    if (closing || window.isDestroyed()) {
      close()

      return
    }

    active?.close()

    active = { origin, socket, owned, close }

    await window.loadURL(link.href)

    navigated()
  }
}

app.on('window-all-closed', () => app.quit())

const start = async () => {
  if (!app.requestSingleInstanceLock()) {
    app.quit()

    return
  }

  const connect = openWindow()

  const input = runtime?.messages ?? desktopMessages(process.stdin)

  request()

  for await (const line of input) {
    if (closing) {
      return
    }

    await connect(line)
  }

  if (runtime) {
    fail()
  } else {
    app.quit()
  }
}

if (app.isPackaged) {
  try {
    if (smoke) {
      Effect.runSync(Config.schema(Schema.NonEmptyString, 'HARNESS_DATABASE'))

      if (Effect.runSync(Config.String('HARNESS_SMOKE_VERSION')) !== app.getVersion()) {
        throw new Error('Packaged desktop version mismatch')
      }
    }

    startup = setTimeout(fail, 45_000)

    runtime = launchRuntime(fail)

    app.on('will-quit', waitForServer)

    process.once('SIGINT', () => app.quit())

    process.once('SIGTERM', () => app.quit())

    const directory = await runtime.profile()

    app.setPath('userData', directory)

    app.setPath('sessionData', directory)
  } catch {
    fail()
  }
}

app.once('ready', () => {
  if (!closing) {
    void start().catch(fail)
  }
})
