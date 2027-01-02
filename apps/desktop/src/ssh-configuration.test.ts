import { beforeAll, describe, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Cause, Deferred, Effect, FileSystem, Option, Sink, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { nodeCommand } from './node-discovery.ts'
import { pairSshWorkspace, sshDestination } from './ssh-pairing.ts'
import { sshNode, sshServer } from './ssh-server.fixture.ts'
import { withSshWorkspace } from './ssh-workspace.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

const diagnostics =
  (line: string) => (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) => {
      if (command._tag === 'StandardCommand' && command.command === '/usr/bin/ssh-keygen') {
        return spawner.spawn(command)
      }

      return spawner.spawn(ChildProcess.make('/usr/bin/true')).pipe(
        Effect.map((handle) =>
          ChildProcessSpawner.makeHandle({
            ...handle,
            stderr: Stream.make(new TextEncoder().encode(line)),
          }),
        ),
      )
    })

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { credentials, provider, socket } = yield* sshNode('local')
  const directory = dirname(credentials)
  const output = join(directory, 'existing')
  const config = join(directory, 'route')
  const parent = join(directory, 'parent')
  const folder = join(parent, 'ssh')
  const knownHosts = join(folder, 'known_hosts')

  const route = {
    user: 'client',
    host: '127.0.0.1',
    port: 22,
    knownHosts,
    identityFile: join(directory, 'key'),
  }

  yield* fs.writeFileString(output, 'keep me', { mode: 0o600 })

  const error = yield* pairSshWorkspace(output).pipe(
    Effect.provide(provider),
    Effect.match({ onFailure: ({ reason }) => reason, onSuccess: () => 'Overwritten' }),
  )

  const contents = yield* fs.readFileString(output)

  yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 })

  yield* fs.writeFileString(knownHosts, '', { mode: 0o644 })

  const write = (file: string) =>
    fs.writeFileString(config, JSON.stringify({ ...route, knownHosts: file }), { mode: 0o600 })

  yield* write(join(folder, 'host~file'))

  const routeError = yield* sshDestination(config, credentials).pipe(Effect.flip)

  yield* write(knownHosts)

  const destination = yield* sshDestination(config, credentials)

  const dial = (line: string) =>
    withSshWorkspace(config, credentials, Effect.void).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, diagnostics(line)),
      Effect.flip,
      Effect.map(({ reason }) => reason),
    )

  const transport = 'ssh: connect to host node port 22: Permission denied'
  const denied = yield* dial(transport)
  const login = yield* dial('operator@node: Permission denied (publickey).')

  yield* fs.chmod(knownHosts, 0o664)

  const writable = yield* dial(transport)

  yield* fs.chmod(knownHosts, 0o644)

  yield* fs.chmod(parent, 0o777)

  const replaceable = yield* dial(transport)

  yield* fs.chmod(parent, 0o700)

  const foreign = yield* fs.realPath(knownHosts)

  const owner = yield* dial(transport).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      lstat: (path) =>
        fs
          .lstat(path)
          .pipe(
            Effect.map((info) =>
              path === foreign
                ? { ...info, uid: Option.some((process.getuid?.() ?? 0) + 1) }
                : info,
            ),
          ),
    }),
  )

  const link = join(directory, 'alias')

  yield* fs.symlink(folder, link)

  yield* write(join(link, 'known_hosts'))

  const alias = yield* dial(transport)

  yield* write(knownHosts)

  yield* fs.remove(knownHosts)

  const missing = yield* dial(transport)

  yield* fs.symlink(output, knownHosts)

  const symlink = yield* dial(transport)

  const daemon = real
    ? yield* sshServer.pipe(
        Effect.updateService(
          ChildProcessSpawner.ChildProcessSpawner,
          diagnostics(
            'sensitive fixture path\nBind to port 22 on 127.0.0.1 failed: Address already in use.\nCannot bind any address.\n',
          ),
        ),
        Effect.sandbox,
        Effect.flip,
        Effect.map(Cause.squash),
      )
    : undefined

  return {
    socket,
    published: destination.server.socket,
    routeError: routeError.reason,
    error,
    contents,
    denied,
    login,
    writable,
    replaceable,
    owner,
    alias,
    symlink,
    missing,
    daemon,
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('exports a published socket with a tilde without allowing it in SSH route paths', () => {
  expect(observed.socket).toContain('~')
  expect(observed.published).toBe(observed.socket)
  expect(observed.routeError).toBe('Configuration')
})

test('pairing never replaces an existing output file', () => {
  expect(observed.error).toBe('Pairing')
  expect(observed.contents).toBe('keep me')
})

test('distinguishes a rejected connection from a rejected login', () => {
  expect(observed.denied).toBe('Connection')
  expect(observed.login).toBe('Authentication')
})

test('rejects a writable, foreign or replaceable known-hosts file before SSH starts', () => {
  expect(observed.writable).toBe('Configuration')
  expect(observed.replaceable).toBe('Configuration')
  expect(observed.owner).toBe('Configuration')
  expect(observed.alias).toBe('Configuration')
  expect(observed.symlink).toBe('Configuration')
  expect(observed.missing).toBe('Configuration')
})

test.if(real)('reports the disposable listener conflict without exposing raw diagnostics', () => {
  expect(observed.daemon).toBe('The disposable sshd could not listen: address already in use')
})

const stderrScenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'ssh-stderr-' })

  const route = {
    user: 'client',
    host: '127.0.0.1',
    port: 22,
    knownHosts: join(directory, 'known_hosts'),
    identityFile: join(directory, 'key'),
  }

  yield* fs.writeFileString(route.knownHosts, '', { mode: 0o600 })

  const observe = (...chunks: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const drained = yield* Deferred.make<void>()

      const stderr = Stream.fromIterable(chunks).pipe(
        Stream.encodeText,
        Stream.concat(Stream.fromEffect(Deferred.succeed(drained, undefined)).pipe(Stream.drain)),
      )

      const code = ChildProcessSpawner.ExitCode(255)

      const child = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: 'Exited', code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr,
        all: stderr,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      })

      const spawner = ChildProcessSpawner.make(() => Effect.succeed(child))

      const error = yield* nodeCommand(route, 'fixture').pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flip,
      )

      return { error, drained: yield* Deferred.isDone(drained) }
    })

  const longLine = 'x'.repeat(48_000)

  return {
    banner: yield* observe(
      'private banner line\n'.repeat(4096),
      'banner end\r',
      '\nprivate login: Perm',
      'ission denied (public',
      'key).\r',
      '\nConnection timed out\n',
    ),
    terminated: yield* observe(
      longLine,
      longLine,
      'Host key verification failed\noperator@node: Permission ',
      'denied (publickey).',
    ),
    refused: yield* observe(
      'Received disconnect from 127.0.0.1 port 22:2: Too many authen',
      'tication failures\nDisconnected from 127.0.0.1 port 22\n',
    ),
    changedHost: yield* observe(
      'Warning: Identity file /tmp/key not accessible: Operation timed out.\nConnection tim',
      'ed out during banner exchange\n@ WARNING: REMOTE HOST IDENTIFI',
      'CATION HAS CHANGED! @\nHost key verification failed.\n',
    ),
    slow: yield* observe('ssh: connect to host node port 22: Operation timed out\nclosed\n'),
    unterminated: yield* observe(longLine, longLine, 'Host key verification failed'),
  }
})

describe('SSH stderr diagnostics', () => {
  let observed: Effect.Success<typeof stderrScenario>

  beforeAll(async () => {
    observed = await Effect.runPromise(
      stderrScenario.pipe(
        Effect.scoped,
        Effect.provide(BunServices.layer),
        Effect.timeout('30 seconds'),
      ),
    )
  })

  test('classifies a fragmented login rejection after a long banner and drains the rest', () => {
    expect(observed.banner.error.reason).toBe('Authentication')
    expect(observed.banner.drained).toBe(true)
    expect(JSON.stringify(observed.banner.error)).not.toContain('private')
  })

  test('classifies the final unterminated diagnostic after an oversized line', () => {
    expect(observed.terminated.error.reason).toBe('Authentication')
    expect(observed.terminated.drained).toBe(true)
  })

  test('a refused login or host key outranks an earlier timeout, even in fragments', () => {
    expect(observed.refused.error.reason).toBe('Authentication')
    expect(observed.changedHost.error.reason).toBe('HostKey')
    expect(observed.slow.error.reason).toBe('Timeout')
  })

  test('drains an oversized unterminated line without classifying its discarded suffix', () => {
    expect(observed.unterminated.error.reason).toBe('Connection')
    expect(observed.unterminated.drained).toBe(true)
  })
})
