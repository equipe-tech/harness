import { afterAll } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let directory: string | undefined

export const browserDataStore = () => {
  if (process.env.HARNESS_TEST_TMPDIR === tmpdir()) {
    return 'ephemeral'
  }

  directory ??= mkdtempSync(join(tmpdir(), 'harness-chrome-'))

  return { directory }
}

afterAll(async () => {
  if (directory !== undefined) {
    Bun.WebView.closeAll()

    await rm(directory, { recursive: true, force: true, maxRetries: 10 })

    directory = undefined
  }
})
