import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { sharedBrowserPage, waitFor } from '../../web/src/browser.test-utils.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'

const openPage = sharedBrowserPage()

test('serves a worker that reports its load before any request and colors a saved fence', () =>
  Effect.gen(function* () {
    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    const { colored, first } = yield* Effect.promise(async () => {
      const page = await openPage(1280, 800)

      await page.navigate(new URL('/?thread=case-worked', url).href)

      return {
        colored: await waitFor(
          page,
          "document.querySelector('.code-block .syntax-keyword')",
          10_000,
        ),
        first: await page.evaluate<string>(`new Promise((resolve) => {
          const worker = new Worker('/highlight-worker.js?start=idle', { type: 'module' })
          const finish = (outcome) => {
            worker.terminate()
            resolve(outcome)
          }
          worker.onmessage = ({ data }) => finish(data)
          worker.onerror = () => finish('error')
          setTimeout(() => finish('silent'), 10_000)
        })`),
      }
    })

    expect(colored).toBe(true)
    expect(first).toBe('loaded')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
