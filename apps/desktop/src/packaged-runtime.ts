import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

import { Schema, Stream } from 'effect'

import { nodeChannels } from './node-channels.ts'
import { schedule } from './startup-deadline.ts'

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

type Exit = { readonly code: number | null; readonly signal: NodeJS.Signals | null }

export const launchRuntime = (
  failed: () => void,
  resources = process.resourcesPath,
  scheduled = schedule,
) => {
  const child = spawn(join(resources, 'harness-server'), [process.cwd()], {
    cwd: resources,
    env: { ...process.env, PATH: desktopPath(process.env.PATH, homedir(), process.platform) },
    stdio: ['pipe', 'pipe', 'ignore'],
  })

  const exited = new Promise<Exit>((resolve) => {
    child.once('error', () => resolve({ code: null, signal: null }))

    child.once('exit', (code, signal) => resolve({ code, signal }))
  })

  let stopping = false
  let changing = false

  const disconnected = () => {
    if (!stopping) {
      failed()
    }
  }

  child.stdin.on('error', disconnected)

  void exited.then(disconnected)

  const replies = desktopMessages(child.stdout, 'desktop:')

  async function* responses() {
    for await (const reply of replies) {
      if (!reply.startsWith(nodeChannels.prefix)) {
        changing = false
      }

      yield reply
    }
  }

  const messages = responses()

  return {
    async profile() {
      const first = await messages.next()

      return readProfile(first.value)
    },
    request: (action: string) => {
      if (!action.startsWith(nodeChannels.prefix)) {
        changing = action !== 'connect'
      }

      child.stdin.write(`${action}\n`)
    },
    messages,
    async stop(updating: boolean, holdRuns: boolean) {
      stopping = true

      if (holdRuns) {
        child.stdin.write('quit\n')
      }

      child.stdin.end()

      if (changing) {
        return (await exited).code === 0
      }

      let abandoned = false

      const cancel = scheduled(
        () => {
          abandoned = updating

          child.kill('SIGKILL')
        },
        updating ? 1000 : 10_000,
      )

      try {
        const { code, signal } = await exited

        return code === 0 || (abandoned && signal === 'SIGKILL')
      } finally {
        cancel()
      }
    },
  }
}
