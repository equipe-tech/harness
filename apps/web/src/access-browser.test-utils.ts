import { afterAll, beforeAll } from 'bun:test'

import { pairingResponse } from './access.fixture.ts'
import { sharedBrowserPage } from './browser.test-utils.ts'

export const sessionTests = () => {
  let server: Bun.Server<undefined>
  const openPage = sharedBrowserPage()

  beforeAll(async () => {
    const build = await Bun.build({
      entrypoints: [
        Bun.fileURLToPath(import.meta.resolve('./main.ts')),
        Bun.fileURLToPath(import.meta.resolve('./new-chat-storage.fixture.ts')),
      ],
      target: 'browser',
    })

    const bundle = build.outputs.find((output) => output.path.endsWith('/main.js'))

    const access = build.outputs.find((output) =>
      output.path.endsWith('/new-chat-storage.fixture.js'),
    )

    if (!bundle || !access) {
      throw new Error('Missing browser entry bundle')
    }

    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      routes: {
        '/': new Response('<div id="app"></div>', { headers: { 'Content-Type': 'text/html' } }),
        '/appearance': new Response(
          '<link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/styles.css"><div id="app"></div>',
          { headers: { 'Content-Type': 'text/html' } },
        ),
        '/tokens.css': new Response(Bun.file(new URL('./tokens.css', import.meta.url))),
        '/styles.css': new Response(Bun.file(new URL('./styles.css', import.meta.url))),
        '/locked': new Response('Locked'),
        '/pair': new Response(
          '<p id="pairing" hidden></p><script type="module" src="/main.js"></script>',
          {
            headers: { 'Content-Type': 'text/html' },
          },
        ),
        '/session': pairingResponse,
        '/main.js': new Response(bundle, { headers: { 'Content-Type': 'text/javascript' } }),
        '/access.js': new Response(access, { headers: { 'Content-Type': 'text/javascript' } }),
      },
    })
  })

  afterAll(() => server.stop(true))

  const sessionTab = async (action: string, paired = true) => {
    const page = await openPage()

    await page.navigate(server.url.href)

    await page.evaluate('localStorage.clear()')

    return await page.evaluate(`(async () => {
    const session = 'harness/session'
    const draft = 'harness/new-chat-draft'
    if (${paired}) localStorage.setItem(session, 'first')
    else localStorage.removeItem(session)
    const tab = document.createElement('iframe')
    document.body.append(tab)
    const ready = new Promise(resolve =>
      window.addEventListener('opened', event => resolve(event.detail), { once: true }))
    const script = tab.contentDocument.createElement('script')
    script.type = 'module'
    script.textContent = "import {openTab} from '/access.js'; window.openTab = openTab; parent.dispatchEvent(new CustomEvent('opened', {detail: openTab()}))"
    tab.contentDocument.body.append(script)
    const access = await ready
    const failureOf = operation => {
      try {
        operation()
      } catch (error) {
        return error.name
      }
    }
    const locked = new Promise(resolve => {
      tab.onload = () => resolve(tab.contentWindow.location.pathname)
    })
    const upgrade = () => new Promise(resolve => {
      tab.onload = () => {
        if (tab.contentWindow.location.pathname === '/') resolve()
      }
      tab.src = '/pair#token=upgrade'
    })
    ${action}
  })()`)
  }

  return { openPage, sessionTab, url: () => server.url }
}
