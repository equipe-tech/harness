import { beforeAll, expect, test } from 'bun:test'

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
  scripts: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('.js')).map((entry) => [entry.name.split('/').pop(), Math.round(entry.startTime), Math.round(entry.responseEnd), entry.responseStatus]),
})`

const events: Array<string> = []

const note = (...parts: ReadonlyArray<unknown>) => {
  events.push([Math.round(performance.now()), ...parts].join(' '))
}

const summary = (data: string | Uint8Array) =>
  typeof data === 'string' ? data.slice(0, 90) : 'binary'

const watchedHandler = <Data>(handler: Bun.WebSocketHandler<Data>): Bun.WebSocketHandler<Data> => ({
  ...handler,
  open: (socket) => {
    note('open')

    return handler.open?.(socket)
  },
  message: (socket, data) => {
    note('in', summary(data))

    return handler.message?.(socket, data)
  },
  close: (socket, code, reason) => {
    note('close', code, reason)

    return handler.close?.(socket, code, reason)
  },
})

const watchServer = () => {
  const serve = Bun.serve

  const watched = <Data>(options: Bun.Serve.Options<Data>) =>
    serve(
      'websocket' in options && options.websocket
        ? { ...options, websocket: watchedHandler(options.websocket) }
        : options,
    )

  Object.assign(Bun, { serve: watched })
}

const load = (name: string, openPage: ReturnType<typeof sharedBrowserPage>) =>
  Effect.gen(function* () {
    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    return yield* Effect.promise(async () => {
      const page = await openPage(1280, 800)

      await page.navigate(new URL('/?thread=case-worked', url).href)

      const found = await waitFor(
        page,
        "document.querySelector('.code-block .syntax-keyword')",
        10_000,
      )

      if (!found) {
        const seen = await page.evaluate<string>(state)

        const later = await waitFor(page, "document.querySelector('.code-block')", 5000)

        process.stdout.write(
          `PROBE ${name} false later=${later} ${seen} ${JSON.stringify(events)}\n`,
        )
      }

      return found
    })
  }).pipe(Effect.scoped)

export const probeHighlight = (name: string) => {
  const openPage = sharedBrowserPage()

  beforeAll(() => {
    watchServer()
  })

  test.each([1, 2])(`probe ${name} load %d`, () =>
    Effect.gen(function* () {
      const colored = yield* load(name, openPage)

      process.stdout.write(`PROBE ${name} load ${colored}\n`)

      expect(colored).toBe(true)
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise),
  )
}
