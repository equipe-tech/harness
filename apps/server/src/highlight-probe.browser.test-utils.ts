import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { sharedBrowserPage, waitFor } from '../../web/src/browser.test-utils.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'

const state = `JSON.stringify({
  now: Math.round(performance.now()),
  blocks: document.querySelectorAll('.code-block').length,
  text: document.body.innerText.slice(0, 160),
  scripts: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('.js')).map((entry) => [entry.name.split('/').pop(), Math.round(entry.startTime), Math.round(entry.responseEnd), entry.responseStatus]),
})`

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
