import { afterAll } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { lstat, readlink, rm, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

let directory: string | undefined

export const browserDataStore = () => {
  if (process.env.HARNESS_TEST_TMPDIR === tmpdir()) {
    return 'ephemeral'
  }

  directory ??= mkdtempSync(join(tmpdir(), 'harness-chrome-'))

  return { directory }
}

const removeBrowserSocket = async (profile: string) => {
  const socket = await readlink(join(profile, 'SingletonSocket'))

  if (basename(socket) !== 'SingletonSocket') {
    return
  }

  const parent = dirname(socket)

  if (
    dirname(parent) !== dirname(profile) ||
    !/^(?:com\.google\.Chrome|org\.chromium\.Chromium)\.[a-zA-Z0-9]{6}$/u.test(basename(parent)) ||
    !(await lstat(parent)).isDirectory() ||
    !(await lstat(socket)).isSocket()
  ) {
    return
  }

  const cookie = join(parent, 'SingletonCookie')

  const expected = await readlink(join(profile, 'SingletonCookie'))

  if ((await readlink(cookie)) === expected) {
    await unlink(socket)

    await unlink(cookie)

    await rmdir(parent)
  }
}

afterAll(async () => {
  if (directory === undefined) {
    return
  }

  Bun.WebView.closeAll()

  try {
    await removeBrowserSocket(directory)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10 })

    directory = undefined
  }
})
