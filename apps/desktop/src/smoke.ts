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

export const watchWorkspace = (window: BrowserWindow, opened: () => void, failed: () => void) => {
  const contents = window.webContents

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
