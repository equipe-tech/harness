import { join } from 'node:path'

import type { DesktopNodeEvent, DesktopNodeRequest } from '@harness/contracts/desktop-nodes'
import { EnvironmentId } from '@harness/contracts/ids'
import { environmentHeader, WorkspaceEnvironment } from '@harness/contracts/workspace-environment'
import { Effect, Redacted, Schema } from 'effect'

import { connect } from '../../server/src/environment-node.fixture.ts'
import { desktopNodes } from '../../web/src/workspace/services/DesktopConnection.ts'
import { nodeChannels } from '../src/node-channels.ts'
import { nodeRequest, readNodeEvent } from '../src/node-pipe.ts'
import { desktopMessages } from '../src/packaged-runtime.ts'

export type Scenario = {
  readonly environments: number
  readonly threads: number
  readonly producers: number
  readonly rttMs: number
}

export const ssh = Bun.argv.includes('--ssh')

const readIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(EnvironmentId)))
const readStall = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Number))
const readEnvironment = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceEnvironment))

const readLink = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ link: Schema.String, owned: Schema.Literal(true) })),
)

const spawn = (command: ReadonlyArray<string>, home: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, '--no-env-file', '--no-install', ...command], {
        cwd: home,
        env: {
          HOME: home,
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          LC_ALL: 'C',
          HARNESS_DATABASE: join(home, 'threads.sqlite'),
          HARNESS_PORT: '0',
          ...(ssh && { HARNESS_TEST_SSHD: '1' }),
        },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
      }),
    ),
    (child) =>
      Effect.promise(async () => {
        await child.stdin.end()

        await child.exited
      }),
  )

export const startNodes = Effect.fnUntraced(function* (
  home: string,
  { environments, threads, rttMs }: Scenario,
) {
  const child = yield* spawn(
    [
      join(import.meta.dir, '../../server/scripts/environment-scale-nodes.ts'),
      JSON.stringify({ home, environments, threads, rttMs, ssh }),
    ],
    home,
  )

  const replies = desktopMessages(child.stdout)

  const next = Effect.promise(async () => {
    const reply = await replies.next()

    if (reply.done) {
      throw new Error('The node host stopped')
    }

    return reply.value
  })

  return {
    ids: readIds(yield* next),
    stall: Effect.sync(() => child.stdin.write('\n')).pipe(
      Effect.andThen(next),
      Effect.map(readStall),
    ),
  }
})

export const startSidecar = Effect.fnUntraced(function* (home: string) {
  const entry = ssh ? 'sidecar.ts' : 'sidecar-forward.fixture.ts'
  const child = yield* spawn([join(import.meta.dir, '../src', entry)], home)
  const document = crypto.randomUUID()
  const replies = desktopMessages(child.stdout, 'desktop:')
  const listeners = new Set<(event: DesktopNodeEvent) => void>()
  const pipe = { frames: 0, bytes: 0, largest: 0 }

  const write = (line: string) => {
    void child.stdin.write(`${line}\n`)

    void child.stdin.flush()
  }

  yield* Effect.promise(() => replies.next())

  write('connect')

  const link = new URL(readLink((yield* Effect.promise(() => replies.next())).value).link)

  const pump = Effect.promise(async () => {
    for await (const line of replies) {
      const event = line.startsWith(nodeChannels.prefix) && readNodeEvent(line, document)

      if (event) {
        pipe.frames += 1

        pipe.bytes += line.length

        pipe.largest = Math.max(pipe.largest, line.length)

        listeners.forEach((listen) => listen(event))
      }
    }
  })

  yield* Effect.forkScoped(pump)

  const nodes = desktopNodes({
    send: (request: DesktopNodeRequest) => write(nodeRequest(document, request)),
    subscribe: (listen) => {
      listeners.add(listen)

      return () => listeners.delete(listen)
    },
  })

  if (!nodes) {
    return yield* Effect.die('Missing node bridge')
  }

  return { nodes, link, pid: child.pid, pipe }
})

export const connectLocal = Effect.fnUntraced(function* (link: URL) {
  const response = yield* Effect.promise(() =>
    fetch(new URL('/session', link), {
      method: 'POST',
      headers: { origin: link.origin },
      body: link.hash.slice('#token='.length),
    }),
  )

  const { id } = readEnvironment(response.headers.get(environmentHeader))
  const token = Redacted.make(yield* Effect.promise(() => response.text()))

  return yield* connect({ _tag: 'Paired', expected: id, origin: link.origin, token })
})

const output = (command: ReadonlyArray<string>) =>
  Effect.promise(() => new Response(Bun.spawn([...command], { stderr: 'ignore' }).stdout).text())

export const usage = Effect.fnUntraced(function* (pid: number) {
  const [rss = '0', time = '0:0'] = (yield* output(['ps', '-o', 'rss=,time=', '-p', String(pid)]))
    .trim()
    .split(/\s+/u)

  const cpuSeconds = time.split(':').reduce((total, part) => total * 60 + Number(part), 0)

  return { rssMb: Math.round(Number(rss) / 1024), cpuSeconds }
})

export const tunnels = (pid: number) =>
  Effect.map(output(['pgrep', '-P', String(pid), '-f', '/tmp/harness-ssh-']), (pids) =>
    pids.split('\n').filter(Boolean).map(Number),
  )
