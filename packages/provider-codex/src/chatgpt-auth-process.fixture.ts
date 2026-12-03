import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { Effect, Redacted } from 'effect'

import { CredentialStore } from './credential-store.ts'

export const fileStore = (path: string) =>
  CredentialStore.layerSecret({
    get: Effect.sync(() => (existsSync(path) ? Redacted.make(readFileSync(path, 'utf8')) : null)),
    set: (value) => Effect.sync(() => writeFileSync(path, Redacted.value(value))),
    delete: Effect.sync(() => rmSync(path, { force: true })),
  })

type ChildCommand = 'refresh' | 'sign-out'

const childScript = fileURLToPath(new URL('./chatgpt-auth-child.fixture.ts', import.meta.url))

const spawn = (command: ChildCommand, credentialFile: string, lockFile: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, childScript, command, credentialFile, lockFile], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
      }),
    ),
    (child) =>
      Effect.promise(async () => {
        child.kill()

        await child.exited
      }),
  )

export const startAuthProcess = Effect.fnUntraced(function* (
  command: ChildCommand,
  credentialFile: string,
  lockFile: string,
) {
  const child = yield* spawn(command, credentialFile, lockFile)

  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
  let output = ''

  const printed = async (line: string): Promise<void> => {
    if (output.split('\n').includes(line)) {
      return
    }

    const { value, done } = await reader.read()

    if (done) {
      throw new Error(`The ${command} process exited before printing ${line}.`)
    }

    output += value

    return printed(line)
  }

  return {
    printed: (line: string) => Effect.promise(() => printed(line)),
    release: Effect.promise(async () => {
      await child.stdin.end()
    }),
    exitCode: Effect.promise(() => child.exited),
  }
})
