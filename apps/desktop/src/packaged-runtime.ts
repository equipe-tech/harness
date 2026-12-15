import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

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

export const desktopPath = (
  inherited: string | undefined,
  home: string,
  platform: NodeJS.Platform,
) => {
  const directories = new Set(inherited?.split(delimiter).filter(isAbsolute))

  if (directories.size === 0) {
    directories.add('/usr/bin').add('/bin')
  }

  if (isAbsolute(home) && !home.includes(delimiter)) {
    directories.add(join(home, '.local', 'bin'))
  }

  if (platform === 'darwin') {
    directories.add('/opt/homebrew/bin')
  }

  return [...directories.add('/usr/local/bin')].join(delimiter)
}

export const launchRuntime = (failed: () => void) => {
  const resources = process.resourcesPath
  const executable = join(resources, 'runtime', 'bun')
  const server = join(resources, 'server', 'server.js')

  const child = spawn(executable, ['--no-env-file', '--no-install', server, process.cwd()], {
    cwd: resources,
    env: { ...process.env, PATH: desktopPath(process.env.PATH, homedir(), process.platform) },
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
    request: (action: string) => child.stdin.write(`${action}\n`),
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
