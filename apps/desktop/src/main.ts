import { join } from 'node:path'

import { Config, Effect, Schema } from 'effect'
import { app, autoUpdater, BrowserWindow, dialog, powerMonitor, screen, shell } from 'electron'

import { appShutdown } from './app-shutdown.ts'
import { destination, pairingUrl, previewFrame, serviceAction } from './navigation.ts'
import { nodeChannels } from './node-channels.ts'
import { desktopMessages, launchRuntime } from './packaged-runtime.ts'
import { confirmService, confirmServiceUpgrade } from './service-confirmation.ts'
import { smokeFlag, watchWorkspace } from './smoke.ts'
import { showProgress } from './startup-page.ts'
import { startupReply } from './startup-reply.ts'
import type { Connection } from './startup-reply.ts'
import { startUpdates } from './update.ts'
import { windowDrafts } from './window-drafts.ts'
import { windowNodes } from './window-nodes.ts'
import { windowPlacement } from './window-state.ts'
import { bindWorkspace } from './workspace-proxy.ts'
import { workspaceReplacement } from './workspace-replacement.ts'

type Workspace = {
  readonly origin: string
  readonly socket: string
  readonly owned: boolean
  readonly close: () => void
}

const permitted = (permission: string) =>
  permission === 'notifications' || permission === 'clipboard-sanitized-write'

const smoke = app.isPackaged && smokeFlag('HARNESS_DESKTOP_SMOKE')

let runtime: ReturnType<typeof launchRuntime> | undefined
let smokePassed = false
let installing = () => false

const { deadline, shutdown, isClosing } = appShutdown({
  stopServer: async (updating, failed) => runtime?.stop(updating, !failed && !installing()),
  incomplete: () => smoke && !smokePassed,
  showErrorBox: (title, content) => {
    if (!smoke) {
      dialog.showErrorBox(title, content)
    }
  },
  exit: (code) => app.exit(code),
  quit: () => {
    app.off('will-quit', waitForServer)

    app.quit()
  },
})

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

const browserFeatures = [
  process.platform === 'darwin' && 'HarnessGlass',
  controls && 'HarnessServiceControls',
].filter(Boolean)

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
      backgroundColor: '#00000000',
      vibrancy: 'under-window',
      visualEffectState: 'active',
      enableLargerThanScreen: smoke,
      titleBarStyle: 'hidden',
      titleBarOverlay: true,
      trafficLightPosition: { x: 18, y: 18 },
    }),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: join(import.meta.dirname, 'preload.cjs'),
      additionalArguments: updates ? ['--harness-updates'] : [],
    },
  })

  const contents = window.webContents
  let active: Workspace | undefined
  let replacing = false
  let pending = true
  let connecting = true
  let quitting = false
  let draftsConfirmed = false

  window.on('close', () => placement.capture(window))

  contents.setUserAgent([contents.getUserAgent(), ...browserFeatures].join(' '))

  contents.once('render-process-gone', fail)

  if (smoke) {
    watchWorkspace(
      window,
      () => {
        smokePassed = draftsConfirmed && !isClosing()
      },
      fail,
    )
  }

  const targetOf = (url: string, frameName?: string) =>
    active === undefined ? 'Blocked' : destination(active.origin, url, frameName)

  const trusted = (url: string) => targetOf(url) === 'Workspace'

  const saveDrafts = windowDrafts(window, () => trusted(contents.getURL()))
  const nodes = windowNodes(window, () => (replacing ? undefined : active), request, powerMonitor)

  const retire = () => {
    replacing = true

    nodes.retire()
  }

  if (app.isPackaged) {
    installing = startUpdates({
      window,
      smoke,
      workspace: () => (pending ? undefined : active),
      trusted,
    })
  }

  window.once('closed', () => active?.close())

  contents.session.setPermissionCheckHandler(
    (_sender, permission, origin) => trusted(origin) && permitted(permission),
  )

  contents.session.setPermissionRequestHandler((_sender, permission, reply, details) =>
    reply(details.isMainFrame && trusted(details.requestingUrl) && permitted(permission)),
  )

  const canInteract = () => !quitting && !isClosing() && !window.isDestroyed()

  const replace = workspaceReplacement(window, saveDrafts, canInteract)

  const replaceWorkspace = (load: () => Promise<void>) => {
    retire()

    return replace(load)
  }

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

        connecting = true

        retire()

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

  contents.setWindowOpenHandler(({ url, frameName }) => {
    const target = targetOf(url, frameName)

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

      connecting = true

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

    window.once('ready-to-show', () => app.on('activate', restore))
  }

  let closingWindow = false

  window.on('close', (event) => {
    if (process.platform === 'darwin' && !smoke && !quitting && !isClosing()) {
      event.preventDefault()

      window.hide()

      void saveDrafts()

      return
    }

    if (trusted(contents.getURL())) {
      event.preventDefault()

      if (!closingWindow) {
        quitting = true

        retire()

        closingWindow = true

        window.hide()

        void saveDrafts()
          .then((saved) => {
            draftsConfirmed = saved === true
          })
          .finally(() => {
            if (!window.isDestroyed()) {
              window.destroy()
            }
          })
      }
    }
  })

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
      if (replacing && trusted(contents.getURL())) {
        await replaceWorkspace(() => {
          replacing = false

          return window.loadURL(contents.getURL())
        })
      }

      return
    }

    const load = async () => {
      const close = await bindWorkspace(contents.session, link, socket)

      if (!canInteract()) {
        close()

        return
      }

      active?.close()

      active = { origin, socket, owned, close }

      replacing = false

      await window.loadURL(link.href)
    }

    return active ? replaceWorkspace(load) : load()
  }

  const startup = startupReply({
    waiting: () => {
      if (!active && canInteract()) {
        deadline.waitForService()

        void showProgress(window, 'restart')
      }
    },
    update: async (started) => {
      if (!connecting || !canInteract()) {
        return
      }

      deadline.update(started)

      if (started) {
        await replaceWorkspace(() => showProgress(window, 'update'))
      }
    },
    quit: () => shutdown(false),
    reportFailure: (message) => {
      deadline.end()

      dialog.showErrorBox('Could not restart the Harness service', message)
    },
    confirm: async (action) => {
      deadline.end()

      const accepted = await confirmServiceUpgrade(action)

      if (accepted && action === 'restart') {
        await replaceWorkspace(() => showProgress(window, 'restart'))
      }

      return accepted
    },
    request: (action) => {
      if (canInteract()) {
        if (action !== 'restart') {
          deadline.start()
        }

        request(action)
      }
    },
    connect,
    connected: (error) => {
      connecting = false

      pending = false

      if (!smoke) {
        deadline.end()
      }

      if (!window.isDestroyed()) {
        window.setProgressBar(-1)

        if (error) {
          dialog.showErrorBox('Could not change the Harness service', error)
        }
      }
    },
  })

  return (line: string) =>
    line.startsWith(nodeChannels.prefix) ? void nodes.receive(line) : startup(line)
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
    if (isClosing()) {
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

    deadline.start()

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
  if (!isClosing()) {
    void start().catch(fail)
  }
})
