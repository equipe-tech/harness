import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./accounts.ts', import.meta.url))

let home: string
let cancelled: Awaited<ReturnType<typeof add>>
let missing: Awaited<ReturnType<typeof add>>

const add = async (name: string, path: string) => {
  const directory = join(home, name)

  await mkdir(directory)

  const child = Bun.spawn([process.execPath, '--no-env-file', script, 'add'], {
    env: { HOME: directory, PATH: path },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  })

  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])

  return {
    exitCode,
    stderr,
    directories: await readdir(join(directory, '.harness', 'claude-accounts')),
  }
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'harness-claude-add-'))

  const signedOut = join(home, 'signed-out-bin')
  const empty = join(home, 'empty-bin')

  await Promise.all([mkdir(signedOut), mkdir(empty)])

  await writeFile(join(signedOut, 'claude'), '#!/bin/sh\necho \'{"loggedIn":false}\'\nexit 1\n', {
    mode: 0o755,
  })

  const results = await Promise.all([add('cancelled', signedOut), add('missing', empty)])

  cancelled = results[0]

  missing = results[1]
})

afterAll(() => rm(home, { recursive: true, force: true }))

test('add exits with an error when the Claude sign-in is cancelled', () => {
  expect(cancelled).toEqual({
    exitCode: 1,
    stderr: 'The Claude sign-in did not complete.\n',
    directories: [],
  })
})

test('add names the missing CLI and leaves no directory behind', () => {
  expect(missing).toEqual({
    exitCode: 1,
    stderr: 'Could not start claude. Executable not found in $PATH: "claude"\n',
    directories: [],
  })
})
