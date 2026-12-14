import { app, BrowserWindow, dialog, shell } from 'electron'

import { destination, pairingUrl } from './navigation.ts'

const readLink = async () => {
  let text = ''

  for await (const chunk of process.stdin.setEncoding('utf8')) {
    text += chunk
  }

  return pairingUrl(text)
}

const permitted = (permission: string) =>
  permission === 'notifications' || permission === 'clipboard-sanitized-write'

const openWindow = async (link: URL) => {
  const window = new BrowserWindow({
    title: 'Harness',
    width: 1280,
    height: 840,
    minWidth: 480,
    minHeight: 400,
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })

  const contents = window.webContents
  const trusted = (url: string) => destination(link.origin, url) === 'Workspace'

  contents.session.setPermissionCheckHandler(
    (_sender, permission, origin) => trusted(origin) && permitted(permission),
  )

  contents.session.setPermissionRequestHandler((_sender, permission, reply, details) =>
    reply(details.isMainFrame && trusted(details.requestingUrl) && permitted(permission)),
  )

  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame || !trusted(event.url)) {
      event.preventDefault()
    }
  })

  contents.on('will-redirect', (event) => {
    if (!trusted(event.url)) {
      event.preventDefault()
    }
  })

  contents.setWindowOpenHandler(({ url }) => {
    const target = destination(link.origin, url)

    if (target !== 'Blocked') {
      const opening = target === 'Workspace' ? window.loadURL(url) : shell.openExternal(url)

      void opening.catch(() => dialog.showErrorBox('Harness', 'Could not open the link.'))
    }

    return { action: 'deny' }
  })

  app.on('second-instance', () => {
    if (window.isMinimized()) {
      window.restore()
    }

    window.show()
  })

  window.once('ready-to-show', () => window.show())

  await window.loadURL(link.href)
}

app.on('window-all-closed', () => app.quit())

const start = async () => {
  if (!app.requestSingleInstanceLock()) {
    app.quit()

    return
  }

  process.stdout.write('connect\n')

  const link = await readLink()

  if (link === undefined) {
    app.exit(1)

    return
  }

  await openWindow(link)
}

app.once('ready', () => {
  void start().catch(() => {
    dialog.showErrorBox(
      'Harness',
      'Could not open the local workspace. Check the server and restart Harness.',
    )

    app.exit(1)
  })
})
