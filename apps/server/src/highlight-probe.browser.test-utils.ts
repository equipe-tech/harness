import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { sharedBrowserPage, waitFor } from '../../web/src/browser.test-utils.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'

const state = `JSON.stringify({
  now: Math.round(performance.now()),
  blocks: document.querySelectorAll('.code-block').length,
  text: document.body.innerText.slice(0, 40),
  html: document.body.innerHTML.replace(/<svg.*?<\\/svg>/g, '').slice(0, 500),
  log: (window.__log ?? []).slice(0, 60),
  scripts: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('.js')).map((entry) => [entry.name.split('/').pop(), Math.round(entry.startTime), Math.round(entry.responseEnd), entry.responseStatus]),
})`

const recorder = `(() => {
  if (window.__log) return
  window.__log = []
  const note = (...parts) => window.__log.push([Math.round(performance.now()), ...parts].join(' '))
  addEventListener('error', (event) => note('error', event.message))
  addEventListener('unhandledrejection', (event) => note('reject', String(event.reason)))
  document.addEventListener('visibilitychange', () => note('visibility', document.visibilityState))
  note('visibility', document.visibilityState, navigator.onLine)
  const Native = window.WebSocket
  window.WebSocket = class extends Native {
    constructor(...options) {
      super(...options)
      note('ws new')
      this.addEventListener('open', () => note('ws open'))
      this.addEventListener('error', () => note('ws error'))
      this.addEventListener('close', (event) => note('ws close', event.code, event.reason))
      this.addEventListener('message', ({ data }) => note('ws in', data.size ?? data.byteLength ?? data.length, typeof data === 'string' ? data.slice(0, 120) : ''))
    }
    send(data) {
      note('ws out', data.size ?? data.byteLength ?? data.length, typeof data === 'string' ? data.slice(0, 160) : '')
      super.send(data)
    }
    close(...options) {
      note('ws closing', ...options)
      super.close(...options)
    }
  }
  const native = window.fetch
  window.fetch = async (...options) => {
    note('fetch', options[0]?.url ?? options[0])
    const response = await native(...options)
    note('fetched', response.status)
    return response
  }
})()`

export const probeHighlight = (name: string) => {
  const openPage = sharedBrowserPage()

  test(`probe ${name}`, () =>
    Effect.gen(function* () {
      const start = performance.now()
      const marks: Record<string, number> = {}

      const mark = (step: string) => {
        marks[step] = Math.round(performance.now() - start)
      }

      const { url } = yield* serveWorkspace({
        port: 0,
        workspace: previewWorkspace,
        folders: previewProjectFolders,
      })

      mark('served')

      const colored = yield* Effect.promise(async () => {
        const page = await openPage(1280, 800)

        mark('opened')

        await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: recorder })

        await page.navigate(new URL('/?thread=case-worked', url).href)

        mark('navigated')

        const found = await waitFor(
          page,
          "document.querySelector('.code-block .syntax-keyword')",
          10_000,
        )

        mark('waited')

        const seen = await page.evaluate<string>(state)

        process.stdout.write(`PROBE ${name} ${found} ${JSON.stringify(marks)} ${seen}\n`)

        return found
      })

      expect(colored).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
}
