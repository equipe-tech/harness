import { Schema, Stream } from 'effect'
import { app, BrowserWindow, dialog, shell } from 'electron'

import { destination, pairingUrl, previewFrame } from './navigation.ts'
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

const openWindow = () => {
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
  let active: Workspace | undefined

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
    if (window.isMinimized()) {
      window.restore()
    }

    window.show()

    if (active && !active.owned) {
      process.stdout.write('connect\n')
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

    active?.close()

    active = { origin, socket, owned, close }

    await window.loadURL(link.href)
  }
}

app.on('window-all-closed', () => app.quit())

const start = async () => {
  if (!app.requestSingleInstanceLock()) {
    app.quit()

    return
  }

  const connect = openWindow()

  const input = Stream.fromAsyncIterable(
    process.stdin,
    () => new Error('Desktop pipe closed'),
  ).pipe(Stream.decodeText(), Stream.splitLines, Stream.toAsyncIterable)

  process.stdout.write('connect\n')

  for await (const line of input) {
    await connect(line)
  }

  app.quit()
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
