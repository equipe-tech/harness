import type { BrowserWindow } from 'electron'

const progress = {
  restart: {
    title: 'Restarting the background service',
    detail: 'This can take a few minutes after an update.',
  },
  update: {
    title: 'Updating your thread history',
    detail: 'This can take a few minutes. Keep Harness open.',
  },
}

const document = ({ title, detail }: (typeof progress)['restart']) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Harness</title>
<style>
  :root { color-scheme: light dark; font: 14px/1.5 system-ui, sans-serif }
  body {
    display: grid; place-content: center; height: 100vh; margin: 0; text-align: center;
    background: light-dark(#fff, #111); color: light-dark(#1a1a1a, #ededed);
    -webkit-app-region: drag; user-select: none; cursor: default
  }
  h1 { margin: 0; font-size: 15px; font-weight: 500 }
  p { margin: 4px 0 0; color: light-dark(#666, #a0a0a0) }
</style>
<main role="status">
  <h1>${title}</h1>
  <p>${detail}</p>
</main>
</html>`

const page = (reason: keyof typeof progress) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(document(progress[reason]))}`

export const showProgress = async (window: BrowserWindow, reason: keyof typeof progress) => {
  const { webContents } = window

  try {
    await window.loadURL(page(reason))

    webContents.once('did-navigate', () => webContents.navigationHistory.clear())
  } catch (error) {
    process.stderr.write(`Could not show the startup page: ${String(error)}\n`)
  }
}
