import { afterAll } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let directory: string | undefined

const launcher = join(import.meta.dirname, 'launch-chrome.sh')

export const browserLaunch = () => {
  if (process.env.HARNESS_TEST_TMPDIR === tmpdir()) {
    return { dataStore: 'ephemeral' as const }
  }

  directory ??= mkdtempSync(join(tmpdir(), 'harness-chrome-'))

  return { dataStore: { directory }, path: launcher }
}

const stopBrowser = async (profile: string) => {
  Bun.WebView.closeAll()

  let running = true

  while (running) {
    const { exited } = Bun.spawn(['pkill', '-KILL', '-f', profile])

    running = (await exited) === 0
  }
}

afterAll(async () => {
  if (directory === undefined) {
    return
  }

  try {
    await stopBrowser(directory)
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10 })

    directory = undefined
  }
})
