import { Config, Effect, Schema } from 'effect'
import { app } from 'electron'
import type { BrowserWindow } from 'electron'

const waitFor = (window: BrowserWindow, selector: string) =>
  window.webContents.executeJavaScript(`new Promise(resolve => {
  const check = () => {
    if (document.querySelector(${JSON.stringify(selector)})) {
      observer.disconnect()
      resolve(true)
    }
  }
  const observer = new MutationObserver(check)
  observer.observe(document.body, { attributes: true, childList: true, subtree: true })
  check()
})`)

const clickRail = async (window: BrowserWindow) => {
  const contents = window.webContents

  const point: unknown = await contents.executeJavaScript(`(() => {
    const bar = navigator.windowControlsOverlay.getTitlebarAreaRect()
    const toggle = document.querySelector('.toggle-rail[aria-expanded="true"]')
    const rect = toggle.getBoundingClientRect()
    if (innerWidth !== 1280 || bar.x <= 0 || rect.left !== bar.x ||
        rect.top < bar.top || rect.bottom > bar.bottom ||
        getComputedStyle(toggle).appRegion !== 'no-drag') {
      throw new Error('Collapse button is not beside the native window controls')
    }
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)

  const position = Schema.decodeUnknownSync(Schema.Struct({ x: Schema.Int, y: Schema.Int }))(point)

  window.focus()

  contents.sendInputEvent({ type: 'mouseDown', ...position, button: 'left', clickCount: 1 })

  contents.sendInputEvent({ type: 'mouseUp', ...position, button: 'left', clickCount: 1 })

  await waitFor(window, '.toggle-rail[aria-expanded="false"]')
}

const checkWorkers = async (window: BrowserWindow) => {
  const contents = window.webContents

  window.setContentSize(1020, window.getContentBounds().height)

  await contents.executeJavaScript(`new Promise(resolve => {
    const width = matchMedia('(width: 1020px)')
    if (width.matches) resolve()
    else width.addEventListener('change', () => resolve(), { once: true })
  })`)

  await waitFor(window, '.toggle-workers')

  await contents.executeJavaScript("document.querySelector('.toggle-workers').click()")

  await waitFor(window, '[data-worker-overview]')

  await contents.executeJavaScript(`(() => {
    const bar = navigator.windowControlsOverlay.getTitlebarAreaRect()
    const overview = document.querySelector('[data-worker-overview]').getBoundingClientRect()
    if (innerWidth !== 1020 || bar.height <= 0 || overview.top < bar.bottom) {
      throw new Error('Workers Overview overlaps the native window controls')
    }
  })()`)
}

const checkWorkspace = async (window: BrowserWindow) => {
  await waitFor(window, 'body:has(#workspace-sidebar) [role="textbox"][contenteditable="true"]')

  process.stderr.write('Desktop smoke: sidebar and editor ready\n')

  if (process.platform === 'darwin') {
    const thread = Effect.runSync(
      Config.String('HARNESS_SMOKE_THREAD').pipe(Config.withDefault('0')),
    )

    if (thread === '1') {
      await checkWorkers(window)
    } else {
      await clickRail(window)
    }
  }
}

const checkDraftQuit = async (window: BrowserWindow, passed: () => void) => {
  const contents = window.webContents
  const { session } = contents
  const flush = session.flushStorageData.bind(session)
  let released = false
  let flushed = false

  await contents.executeJavaScript(`(() => {
    const requested = Promise.withResolvers()
    const release = Promise.withResolvers()
    window.draftRequested = requested.promise
    window.releaseDraft = release.resolve
    window.harnessDesktop.onFlushDrafts(async () => {
      requested.resolve()
      await release.promise
      localStorage.setItem('smoke-draft', 'last edit')
      return localStorage.getItem('smoke-draft') === 'last edit'
    })
  })()`)

  session.flushStorageData = () => {
    flush()

    flushed = released && !window.isDestroyed()
  }

  window.once('closed', () => {
    if (flushed) {
      passed()
    }
  })

  app.quit()

  await contents.executeJavaScript('window.draftRequested')

  released = true

  try {
    await contents.executeJavaScript('window.releaseDraft()')
  } catch (error) {
    if (!flushed) {
      throw error
    }
  }
}

const diagnose = (window: BrowserWindow) => {
  const contents = window.webContents
  const inspector = contents.debugger

  inspector.attach()

  inspector.on('message', (_event, method) => {
    if (method.startsWith('Network.webSocket')) {
      process.stderr.write(`Desktop smoke: ${method}\n`)
    }
  })

  void inspector.sendCommand('Network.enable')

  contents.on('console-message', ({ level, message, lineNumber }) => {
    if (level === 'error' || level === 'warning') {
      process.stderr.write(`Desktop smoke: renderer ${level} at ${lineNumber}: ${message}\n`)
    }
  })

  contents.session.webRequest.onSendHeaders(({ resourceType }) => {
    if (resourceType === 'xhr' || resourceType === 'webSocket') {
      process.stderr.write(`Desktop smoke: sending ${resourceType}\n`)
    }
  })

  contents.session.webRequest.onErrorOccurred(({ resourceType, error }) => {
    process.stderr.write(`Desktop smoke: ${resourceType} failed: ${error}\n`)
  })

  const capture = setTimeout(() => {
    void contents
      .executeJavaScript(`({
      visible: document.visibilityState,
      online: navigator.onLine,
      sidebar: !!document.querySelector('#workspace-sidebar'),
      editor: !!document.querySelector('[role="textbox"]'),
      notice: document.querySelector('.workspace-notice')?.textContent,
      mounted: !!document.querySelector('#app > *')
    })`)
      .then((state: unknown) => {
        process.stderr.write(`Desktop smoke: renderer ${JSON.stringify(state)}\n`)
      })

    void contents.capturePage().then((image) => process.stdout.write(image.toPNG()))
  }, 15_000)

  window.once('closed', () => clearTimeout(capture))
}

export const watchWorkspace = (window: BrowserWindow, passed: () => void, failed: () => void) => {
  const contents = window.webContents

  if (
    Effect.runSync(Config.String('HARNESS_SMOKE_DIAGNOSTICS').pipe(Config.withDefault('0'))) === '1'
  ) {
    diagnose(window)
  }

  process.stderr.write('Desktop smoke: window created\n')

  contents.on('did-fail-load', (_event, code, _reason, _url, main) => {
    process.stderr.write(`Desktop smoke: load failed, code=${code}, main=${main}\n`)
  })

  contents.session.webRequest.onCompleted(({ statusCode, resourceType }) => {
    if (statusCode >= 400 || resourceType === 'mainFrame' || resourceType === 'xhr') {
      process.stderr.write(`Desktop smoke: ${resourceType} status=${statusCode}\n`)
    }
  })

  contents.on('did-finish-load', () => {
    const { pathname } = new URL(contents.getURL())

    if (pathname === '/pair') {
      process.stderr.write('Desktop smoke: pairing page loaded\n')
    }

    if (pathname === '/locked') {
      failed()
    }

    if (pathname === '/') {
      process.stderr.write('Desktop smoke: workspace page loaded\n')

      void checkWorkspace(window)
        .then(() => checkDraftQuit(window, passed))
        .catch(failed)
    }
  })
}
