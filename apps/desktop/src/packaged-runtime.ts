import { spawn } from 'node:child_process'
import { join } from 'node:path'

import { Schema, Stream } from 'effect'

export async function* desktopMessages(input: AsyncIterable<Uint8Array>, prefix = '') {
  yield* Stream.fromAsyncIterable(input, () => new Error('Desktop pipe closed')).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.startsWith(prefix)),
    Stream.map((line) => line.slice(prefix.length)),
    Stream.toAsyncIterable,
  )
}

const readProfile = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.NonEmptyString))

export const launchRuntime = (failed: () => void) => {
  const resources = process.resourcesPath
  const executable = join(resources, 'runtime', 'bun')
  const server = join(resources, 'server', 'server.js')

  const child = spawn(executable, ['--no-env-file', '--no-install', server, process.cwd()], {
    cwd: resources,
    stdio: ['pipe', 'pipe', 'ignore'],
  })

  const exited = new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false))

    child.once('exit', (code) => resolve(code === 0))
  })

  let stopping = false

  const disconnected = () => {
    if (!stopping) {
      failed()
    }
  }

  child.stdin.on('error', disconnected)

  void exited.then(disconnected)

  const messages = desktopMessages(child.stdout, 'desktop:')

  return {
    async profile() {
      const first = await messages.next()

      return readProfile(first.value)
    },
    request: () => child.stdin.write('connect\n'),
    messages,
    async stop() {
      stopping = true

      child.stdin.end()

      const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000)

      try {
        return await exited
      } finally {
        clearTimeout(deadline)
      }
    },
  }
}
