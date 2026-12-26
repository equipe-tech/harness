import { afterAll } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'

let directory: string | undefined

const launcher = join(import.meta.dirname, 'launch-chrome.sh')

export const browserLaunch = () => {
  if (process.env.HARNESS_TEST_TMPDIR === tmpdir()) {
    return { dataStore: 'ephemeral' as const }
  }

  directory ??= mkdtempSync(join(tmpdir(), 'chrome-'))

  return { dataStore: { directory }, path: launcher }
}

const hasCode = (error: unknown, code: string) =>
  error instanceof Error && 'code' in error && error.code === code

const readBrowserGroup = async (profile: string) => {
  try {
    return Number(await readFile(join(profile, 'browser.pid'), 'utf8'))
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return undefined
    }

    throw error
  }
}

const killGroup = (group: number) => {
  try {
    return process.kill(-group, 'SIGKILL')
  } catch (error) {
    if (hasCode(error, 'ESRCH')) {
      return false
    }

    if (hasCode(error, 'EPERM')) {
      return true
    }

    throw error
  }
}

const stopBrowser = async (profile: string) => {
  const group = await readBrowserGroup(profile)

  Bun.WebView.closeAll()

  if (group === undefined) {
    return
  }

  if (!Number.isSafeInteger(group) || group <= 1) {
    throw new Error(`Chrome has no valid process group in ${profile}`)
  }

  const signal = AbortSignal.timeout(10_000)

  while (killGroup(group)) {
    if (signal.aborted) {
      throw new Error(`Chrome process group ${group} is still running`)
    }

    await setTimeout(10)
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
