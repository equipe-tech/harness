import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { sharedBrowserPage, waitFor } from '../../web/src/browser.test-utils.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'

const openPage = sharedBrowserPage()

test('colors a saved fence through the worker of the served page', () =>
  Effect.gen(function* () {
    const { url } = yield* serveWorkspace({
      port: 0,
      workspace: previewWorkspace,
      folders: previewProjectFolders,
    })

    const colored = yield* Effect.promise(async () => {
      const page = await openPage(1280, 800)

      await page.navigate(new URL('/?thread=case-worked', url).href)

      return waitFor(page, "document.querySelector('.code-block .syntax-keyword')", 10_000)
    })

    expect(colored).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
