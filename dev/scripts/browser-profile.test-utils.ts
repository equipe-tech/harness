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

  directory ??= mkdtempSync(join(tmpdir(), 'chrome-'))

  return { dataStore: { directory }, path: launcher }
}

const matchesBrowser = async (command: ReadonlyArray<string>, profile: string) => {
  const literal = profile.replaceAll(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`)
  const pattern = `user-data-dir=${literal}( |$)`

  const code = await Bun.spawn([...command, '-f', pattern], { stdout: 'ignore' }).exited

  if (code > 1) {
    throw new Error(`${command.join(' ')} failed with exit code ${code}`)
  }

  return code === 0
}

const stopBrowser = async (profile: string) => {
  Bun.WebView.closeAll()

  while (await matchesBrowser(['pgrep'], profile)) {
    await matchesBrowser(['pkill', '-KILL'], profile)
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
}, 20_000)
