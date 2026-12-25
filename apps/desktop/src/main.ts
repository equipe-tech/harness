import { join } from 'node:path'

import { Config, Effect, Schema } from 'effect'
import { app, autoUpdater, BrowserWindow, dialog, screen, shell } from 'electron'

import { destination, pairingUrl, previewFrame, serviceAction } from './navigation.ts'
import { desktopMessages, launchRuntime } from './packaged-runtime.ts'
import { confirmService, confirmServiceUpgrade } from './service-confirmation.ts'
import { watchWorkspace } from './smoke.ts'
import { showProgress } from './startup-page.ts'
import { startupReply } from './startup-reply.ts'
import type { Connection } from './startup-reply.ts'
import { startUpdates } from './update.ts'
import { windowPlacement } from './window-state.ts'
import { bindWorkspace } from './workspace-proxy.ts'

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
let updating = false
let startup: ReturnType<typeof setTimeout> | undefined

const shutdown = async (failure: boolean) => {
  if (closing) {
    return
  }

  closing = true

  clearTimeout(startup)

  const clean = await runtime?.stop(updating)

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

const updates = app.isPackaged && !smoke

const controls = !smoke && !Effect.runSync(Config.String('APPIMAGE').pipe(Config.withDefault('')))

const request = (action = 'connect') => {
  if (runtime) {
    runtime.request(action)
  } else {
    process.stdout.write(`${action}\n`)
  }
}

const openWindow = () => {
  const placement = windowPlacement(
    smoke ? null : app.getPath('userData'),
    screen.getAllDisplays().map(({ workArea }) => workArea),
  )

  const window = new BrowserWindow({
    title: 'Harness',
    ...placement.bounds,
    minWidth: 480,
    minHeight: 400,
    show: false,
    ...(process.platform === 'darwin' && {
      enableLargerThanScreen: smoke,
      titleBarStyle: 'hidden',
      titleBarOverlay: true,
      trafficLightPosition: { x: 18, y: 18 },
    }),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      ...(updates && { preload: join(app.getAppPath(), 'preload.cjs') }),
    },
  })

  const contents = window.webContents
  let active: Workspace | undefined
  let pending = true
  let quitting = false

  window.on('close', () => placement.capture(window))

  if (controls) {
    contents.setUserAgent(`${contents.getUserAgent()} HarnessServiceControls`)
  }

  const navigated = () => {
    if (smoke || closing || window.isDestroyed()) {
      return
    }

    clearTimeout(startup)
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

  if (app.isPackaged) {
    startUpdates({ window, smoke, workspace: () => (pending ? undefined : active), trusted })
  }

  window.once('closed', () => active?.close())

  contents.session.setPermissionCheckHandler(
    (_sender, permission, origin) => trusted(origin) && permitted(permission),
  )

  contents.session.setPermissionRequestHandler((_sender, permission, reply, details) =>
    reply(details.isMainFrame && trusted(details.requestingUrl) && permitted(permission)),
  )

  const canInteract = () => !quitting && !closing && !window.isDestroyed()

  const confirm = async (url: string) => {
    if (!controls || !active || pending || !canInteract() || !trusted(contents.getURL())) {
      return
    }

    const action = serviceAction(url, active.owned)

    if (!action) {
      return
    }

    pending = true

    try {
      if ((await confirmService(window, action)) && canInteract()) {
        window.setProgressBar(2)

        request(action)

        return
      }
    } catch {
      dialog.showErrorBox('Harness', 'Could not request a service change.')
    }

    pending = false
  }

  contents.on('will-frame-navigate', (event) => {
    const allowed = event.isMainFrame
      ? trusted(event.url)
      : active !== undefined &&
        event.frame?.parent === contents.mainFrame &&
        event.initiator === contents.mainFrame &&
        previewFrame(active.origin, event.url)

    if (!allowed) {
      event.preventDefault()

      if (event.isMainFrame && event.initiator === contents.mainFrame) {
        void confirm(event.url)
      }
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

  const restore = () => {
    if (!canInteract()) {
      return
    }

    if (window.isMinimized()) {
      window.restore()
    }

    window.show()

    if (active && !active.owned && !pending) {
      pending = true

      request()
    }
  }

  app.on('second-instance', restore)

  if (process.platform === 'darwin' && !smoke) {
    const beginQuit = () => {
      quitting = true
    }

    app.once('before-quit', beginQuit)

    autoUpdater.once('before-quit-for-update', beginQuit)

    window.on('close', (event) => {
      if (!quitting && !closing) {
        event.preventDefault()

        window.hide()
      }
    })

    window.once('ready-to-show', () => app.on('activate', restore))
  }

  window.once('ready-to-show', () => placement.show(window))

  const connect = async (connection: Connection) => {
    const link = pairingUrl(connection.link)

    if (!link) {
      throw new Error('Invalid desktop pairing link')
    }

    const { origin } = link
    const { socket, owned } = connection

    if (
      active?.socket === socket &&
      active.origin === origin &&
      active.owned === owned &&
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

  return startupReply({
    waiting: () => {
      if (!active && canInteract()) {
        clearTimeout(startup)

        startup = setTimeout(fail, 660_000)

        void showProgress(window, 'restart')
      }
    },
    update: (started) => {
      if (active || !canInteract()) {
        return
      }

      updating = started

      clearTimeout(startup)

      if (updating) {
        void showProgress(window, 'update')
      } else {
        startup = setTimeout(fail, 45_000)
      }
    },
    quit: () => shutdown(false),
    reportFailure: (message) => {
      clearTimeout(startup)

      dialog.showErrorBox('Could not restart the Harness service', message)
    },
    confirm: (action) => {
      clearTimeout(startup)

      return confirmServiceUpgrade(action)
    },
    request: (action) => {
      if (canInteract()) {
        if (action === 'restart') {
          void showProgress(window, 'restart')
        } else {
          startup = setTimeout(fail, 45_000)
        }

        request(action)
      }
    },
    connect: async (connection) => {
      await connect(connection)

      pending = false

      if (!window.isDestroyed()) {
        window.setProgressBar(-1)

        if (connection.error) {
          dialog.showErrorBox('Could not change the Harness service', connection.error)
        }
      }
    },
  })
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
