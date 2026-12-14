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

  contents.on('did-finish-load', () => {
    const { pathname } = new URL(contents.getURL())

    if (pathname === '/locked') {
      failed()
    }

    if (pathname === '/') {
      void contents.executeJavaScript(ready).then((result: unknown) => {
        if (result === true) {
          opened()
        } else {
          failed()
        }
      }, failed)
    }
  })
}
