import { Config, Effect } from 'effect'
import type { BrowserWindow } from 'electron'

const ready = `new Promise(resolve => {
  const check = () => {
    if (document.querySelector('#workspace-sidebar') &&
        document.querySelector('[role="textbox"][contenteditable="true"]')) {
      observer.disconnect()
      resolve(true)
    }
  }
  const observer = new MutationObserver(check)
  observer.observe(document.body, { childList: true, subtree: true })
  check()
})`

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

export const watchWorkspace = (window: BrowserWindow, opened: () => void, failed: () => void) => {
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

      void contents.executeJavaScript(ready).then((result: unknown) => {
        if (result === true) {
          process.stderr.write('Desktop smoke: sidebar and editor ready\n')

          opened()
        } else {
          failed()
        }
      }, failed)
    }
  })
}
