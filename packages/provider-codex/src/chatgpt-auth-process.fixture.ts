import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, Layer, Redacted } from 'effect'

import { authLayer } from './chatgpt-auth.fixture.ts'
import { CredentialLock } from './credential-lock.ts'
import { CredentialStore, legacyEntry } from './credential-store.ts'

const fileStore = (path: string) => {
  const file = (name: string) =>
    name === legacyEntry ? path : `${path}.${encodeURIComponent(name)}`

  return CredentialStore.layerVault({
    get: (name) =>
      Effect.sync(() =>
        existsSync(file(name)) ? Redacted.make(readFileSync(file(name), 'utf8')) : null,
      ),
    set: (name, value) => Effect.sync(() => writeFileSync(file(name), Redacted.value(value))),
    delete: (name) => Effect.sync(() => rmSync(file(name), { force: true })),
  })
}

export const fileAuthLayer = (
  respond: Parameters<typeof authLayer>[0],
  credentialFile: string,
  lockFile: string,
  wait?: number,
) =>
  authLayer(
    respond,
    fileStore(credentialFile),
    0,
    CredentialLock.layerFile(lockFile, wait).pipe(Layer.provide(BunFileSystem.layer)),
  )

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
