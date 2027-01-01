import { lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

import { Schema } from 'effect'

import { guardProcesses } from '../../apps/cli/src/process-guard.fixture.ts'

const checkout = realpathSync(resolve(import.meta.dirname, '../..'))
const bun = realpathSync(process.execPath)
const directory = join(checkout, 'dev/scripts')

export const qaSystemPath = [
  '/Library/Developer/CommandLineTools/usr/bin',
  '/Applications/Xcode.app/Contents/Developer/usr/bin',
  '/usr/bin:/bin:/usr/sbin:/sbin',
].join(':')

const quote = (path: string) => "'" + path.replaceAll("'", String.raw`'\''`) + "'"

const makeFolder = (root: string, teamPlanning: boolean, invitationScript?: string) => {
  const folder = join(root, 'server')
  const home = join(folder, 'home')
  const bin = join(folder, 'bin')
  const path = bin + ':' + qaSystemPath
  const database = join(folder, 'threads.sqlite')
  const canary = join(root, 'canary')
  const gh = join(home, '.config/gh')
  const fish = join(home, '.config/fish')
  const tmp = join(folder, 'tmp')
  const stub = join(checkout, 'packages/provider-claude/src/claude-stub.fixture.ts')

  for (const destination of [canary, bin, gh, fish, tmp, join(folder, 'project')]) {
    mkdirSync(destination, { recursive: true, mode: 0o700 })
  }

  writeFileSync(join(canary, 'marker'), 'private\n')

  writeFileSync(database, '', { mode: 0o600, flag: 'wx' })

  writeFileSync(join(folder, 'credentials.log'), '')

  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })

  writeFileSync(
    join(bin, 'claude'),
    '#!/bin/sh\nexec ' + quote(bun) + ' --no-env-file ' + quote(stub) + ' "$@"\n',
    { mode: 0o700 },
  )

  for (const name of ['.profile', '.zprofile']) {
    writeFileSync(join(home, name), 'export PATH=' + quote(path) + '\n')
  }

  writeFileSync(join(fish, 'config.fish'), 'set -gx PATH ' + path.split(':').join(' ') + '\n')

  const env = {
    HOME: home,
    TMPDIR: tmp,
    HARNESS_DATABASE: database,
    ...(teamPlanning && { HARNESS_TEAM_PLANNING: 'true' }),
    ...(teamPlanning && invitationScript && { STUB_INVITATION_SCRIPT: invitationScript }),
    PATH: path,
    SHELL: '/bin/sh',
    LANG: 'en_US.UTF-8',
    STUB_DEFAULT_EMAIL: 'qa@example.com',
    GH_CONFIG_DIR: gh,
    GH_TOKEN: 'invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_SSH_COMMAND: '/usr/bin/false',
  }

  return { folder, database, canary, env }
}

type Workspace = ReturnType<typeof makeFolder>

type Guard = ReturnType<typeof guardProcesses>

type Child = ReturnType<Guard['start']>

const accountHome = () => {
  const result = Bun.spawnSync(['/usr/bin/id', '-P'], { cwd: '/', env: { PATH: qaSystemPath } })
  const home = result.stdout.toString().split(':')[8]

  if (!result.success || !home || !isAbsolute(home)) {
    throw new Error('Could not verify the account home directory.')
  }

  return realpathSync(home)
}

const privateSocket = (path: string) => {
  try {
    return realpathSync(path) === path && lstatSync(path).isSocket()
  } catch {
    return false
  }
}

const qaListener = async () => {
  let target: string | undefined

  const listener = createServer((client) => {
    if (!target || !privateSocket(target)) {
      client.destroy()

      return
    }

    const path = target
    const server = createConnection(path)

    client.once('error', () => client.destroy())

    client.once('close', () => server.destroy())

    server.once('error', () => server.destroy())

    server.once('close', () => client.destroy())

    server.once('connect', () => {
      if (target !== path || !privateSocket(path)) {
        server.destroy()

        return
      }

      client.pipe(server).pipe(client)
    })
  })

  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)

    listener.listen(0, '127.0.0.1', resolve)
  })

  const address = listener.address()

  if (!address || typeof address === 'string') {
    listener.close()

    throw new Error('No QA loopback address.')
  }

  return {
    port: address.port,
    forward: (path: string | undefined) => {
      target = path
    },
    close: () => listener.close(),
  }
}

const sandboxCommand = ({ folder, database, canary }: Workspace, env: NodeJS.ProcessEnv) => {
  const home = accountHome()
  const file = lstatSync(database)

  if (
    realpathSync(folder) !== folder ||
    folder === home ||
    folder.startsWith(home + sep) ||
    !file.isFile() ||
    file.nlink !== 1 ||
    realpathSync(database) !== database ||
    realpathSync(canary) !== canary
  ) {
    throw new Error('QA requires a private temporary folder and database outside the account home.')
  }

  const sandbox = [
    '/usr/bin/sandbox-exec',
    '-f',
    join(directory, 'qa-server.sb'),
    '-D',
    'HOME_FOLDER=' + home,
    '-D',
    'CHECKOUT=' + checkout,
    '-D',
    'FOLDER=' + folder,
    '-D',
    'BUN=' + bun,
    '-D',
    'CANARY=' + canary,
    '-D',
    'QA_PORT=' + env.HARNESS_PORT,
    '-D',
    'DENIED_PORT=9411',
  ]

  const probe = (...args: Array<string>) =>
    Bun.spawnSync([...sandbox, ...args], { cwd: folder, env })

  if (
    !probe('/usr/bin/true').success ||
    probe('/bin/cat', join(canary, 'marker')).signalCode !== 'SIGKILL'
  ) {
    throw new Error('The QA sandbox did not pass the isolation check.')
  }

  return sandbox
}

const decodeReady = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      url: Schema.NonEmptyString,
      link: Schema.NonEmptyString,
      socket: Schema.NonEmptyString,
      environment: Schema.Array(Schema.String),
    }),
  ),
)

const stop = async (child: Child) => {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')

    child.kill('SIGCONT')
  }

  const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000)

  try {
    await child.exited
  } finally {
    clearTimeout(timeout)
  }
}

const launch = async (
  workspace: Workspace,
  guard: Guard,
  port: number,
  members: number,
  posts: number,
) => {
  const env = { ...workspace.env, HARNESS_PORT: String(port) }
  const sandbox = sandboxCommand(workspace, env)

  const child = guard.start({
    cwd: workspace.folder,
    cmd: [
      '/usr/bin/env',
      '-i',
      ...Object.entries(env).map(([key, value]) => key + '=' + value),
      ...sandbox,
      bun,
      '--no-env-file',
      join(directory, 'qa-server-process.ts'),
      String(members),
      String(posts),
    ],
    env,
    stdout: 'pipe',
  })

  const errors = child.stderr.text()
  const startupMs = Math.min(25_000 + posts * 10, 2_147_483_647)
  const timeout = setTimeout(() => child.kill('SIGKILL'), startupMs)

  try {
    let output = ''

    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      output += chunk

      if (output.includes('\n')) {
        const ready = decodeReady(output.slice(0, output.indexOf('\n')))
        const url = new URL(ready.url)

        if (
          url.origin !== 'http://127.0.0.1:' + port ||
          new URL(ready.link).origin !== url.origin ||
          !ready.socket.startsWith(workspace.env.TMPDIR + sep) ||
          !privateSocket(ready.socket)
        ) {
          throw new Error('Unexpected QA server address.')
        }

        return {
          child,
          url,
          link: ready.link,
          environment: ready.environment,
          socket: ready.socket,
        }
      }
    }

    const code = await child.exited

    throw new Error(
      'QA server exited before startup: ' + (child.signalCode ?? code) + '\n' + (await errors),
    )
  } catch (error) {
    await stop(child)

    throw error
  } finally {
    clearTimeout(timeout)
  }
}

export const startQaServer = async ({
  members = 4,
  posts = 0,
  teamPlanning = false,
  invitationScript,
}: {
  readonly members?: number
  readonly posts?: number
  readonly teamPlanning?: boolean
  readonly invitationScript?: string
} = {}) => {
  if (process.platform !== 'darwin') {
    throw new Error('QA requires the macOS sandbox.')
  }

  if (!Number.isSafeInteger(members) || members < 1) {
    throw new Error('--members must be a positive integer.')
  }

  if (!Number.isSafeInteger(posts) || posts < 0) {
    throw new Error('--posts must be a nonnegative integer.')
  }

  const root = realpathSync(mkdtempSync('/tmp/harness-qa-'))
  const guard = guardProcesses(root)
  let listener: Awaited<ReturnType<typeof qaListener>> | undefined

  try {
    const workspace = makeFolder(root, teamPlanning, invitationScript)

    const proxy = await qaListener()

    listener = proxy

    let current = await launch(workspace, guard, proxy.port, members, posts)

    proxy.forward(current.socket)

    return {
      folder: workspace.folder,
      database: workspace.database,
      get url() {
        return current.url
      },
      get link() {
        return current.link
      },
      get pid() {
        return current.child.pid
      },
      get environment() {
        return current.environment
      },
      get exited() {
        return current.child.exited
      },
      restart: async () => {
        proxy.forward(undefined)

        await stop(current.child)

        current = await launch(workspace, guard, proxy.port, 0, 0)

        proxy.forward(current.socket)
      },
      close: async () => {
        proxy.close()

        try {
          await stop(current.child)
        } finally {
          await guard.close()
        }
      },
    }
  } catch (error) {
    listener?.close()

    await guard.close()

    throw error
  }
}

const main = async () => {
  const { values } = parseArgs({
    options: {
      members: { type: 'string', default: '4' },
      posts: { type: 'string', default: '0' },
    },
  })

  const server = await startQaServer({
    members: Number(values.members),
    posts: Number(values.posts),
  })

  const lines = createInterface({ input: process.stdin })
  const quit = Promise.withResolvers<void>()
  const done = () => quit.resolve()

  process.on('SIGINT', done)

  process.on('SIGTERM', done)

  const commands = lines[Symbol.asyncIterator]()

  try {
    while (true) {
      console.log(
        'Pairing link: ' + server.link + '\nFolder: ' + server.folder + '\nPID: ' + server.pid,
      )

      const next = await Promise.race([
        quit.promise,
        commands.next(),
        server.exited.then((code) => {
          throw new Error('QA server exited: ' + code)
        }),
      ])

      if (!next || next.done) {
        return
      }

      if (next.value.trim() === 'r') {
        await server.restart()
      }
    }
  } finally {
    lines.close()

    await server.close()

    process.off('SIGINT', done)

    process.off('SIGTERM', done)
  }
}

if (import.meta.main) {
  await main()
}
