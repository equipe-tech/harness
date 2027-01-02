import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Fiber, FileSystem, Layer, Option, Redacted, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { fetchCheckoutBranch } from './checkout-fetch.ts'
import { git } from './git-checkout.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { environment, privateOrigin } from './private-origin.fixture.ts'
import { localProjectFolders } from './project-folders.ts'
import { remote, remoteStart } from './remote-project.fixture.ts'
import { prepareRemoteBase } from './remote-project.ts'
import { remoteStartAccess } from './remote-start-access.ts'
import { pollUntil, run } from './scenario.test-utils.ts'

const settings = { text: 'Start', model: 'stub', thinking: 'low', speed: 'standard' } as const

test('a private repository that the node prepared starts with the same gh login and no Git helper', () =>
  run(
    Effect.gen(function* () {
      const node = yield* privateOrigin
      const { home, command } = node
      const catalogLayer = threadCatalogLayer(join(home, 'threads.sqlite'))
      const folders = localProjectFolders([], undefined, home)

      const layer = GitHubRepositories.make(command, home).pipe(
        Layer.provide(folders),
        Layer.provideMerge(catalogLayer),
        Layer.provide(BunServices.layer),
      )

      yield* node.signIn('node-token')

      yield* Effect.gen(function* () {
        const catalog = yield* ThreadCatalog
        const repositories = yield* GitHubRepositories
        const project = join(home, 'atlas')

        const events = yield* Stream.runCollect(
          repositories.clone({ login: 'node', owner: 'team', name: 'atlas', path: project }, true),
        )

        expect(events.at(-1)?._tag).toBe('Added')
        expect(yield* git(project, ['remote', 'get-url', 'origin'])).toBe(node.url)

        const latest = yield* node.advance
        const input = { ...settings, ...remoteStart, project, inputId: InputId.make('start') }

        const { id } = yield* catalog.starts
          .reserve(input)
          .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

        expect((yield* prepareRemoteBase(catalog, id, input)).head).toBe(latest)
        expect(yield* git(project, ['config', '--list'])).not.toContain('node-token')
      }).pipe(Effect.provide(layer))
    }),
  ))

test('a refused start names the access problem, and the same request starts at the latest commit after sign-in', () =>
  run(
    Effect.gen(function* () {
      const node = yield* privateOrigin
      const { project, creation, input, reader, threads, provider } = yield* remote()
      const previous = yield* git(project, ['rev-parse', 'refs/remotes/origin/next'])

      yield* node.attach(project)

      const id = yield* creation.create(input)
      const read = reader.GetThread({ id })
      const refused = yield* pollUntil(read, (detail) => !!detail.startup?.failure)

      expect(refused.startup?.failure).toBe('RepositoryUnavailable')
      expect(Option.getOrThrow(yield* threads.starts.remote(id)).head).toBeNull()
      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/next'])).toBe(previous)
      expect(provider.requests).toEqual([])

      yield* node.signIn('node-token')

      const latest = yield* node.advance

      expect(yield* creation.create(input)).toBe(id)

      yield* pollUntil(read, (detail) => detail.status === 'Done')

      const { cwd } = Option.getOrThrow(yield* threads.find(id))

      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(latest)
      expect(node.requests).toEqual(['refused', 'refused', 'authorized'])
    }),
  ))

const checkout = Effect.gen(function* () {
  const node = yield* privateOrigin
  const project = join(node.home, 'project')

  yield* git(node.home, ['init', '--quiet', '--initial-branch=main', project])

  yield* node.attach(project)

  const configure = (key: string, value: string) => git(project, ['config', '--add', key, value])

  const source = (url = node.url) => ({ remote: 'origin', url: Redacted.make(url) })

  const start = (url?: string) =>
    fetchCheckoutBranch(project, 'next', source(url), undefined, () => Effect.void)

  return { ...node, project, configure, source, start }
})

type Checkout = Effect.Success<typeof checkout>

const answers =
  (status: number, headers: Record<string, string> = {}) =>
  (node: Checkout) =>
    Effect.sync(() => {
      node.origin.answer = () => new Response('', { status, headers })
    })

const packet = (line: string) => `${(line.length + 4).toString(16).padStart(4, '0')}${line}`

const refusesPack = (status: number) => (node: Checkout) =>
  Effect.sync(() => {
    const ref = packet(`${node.first} refs/heads/next\0 \n`)
    const refs = `${packet('# service=git-upload-pack\n')}0000${ref}0000`
    const headers = { 'content-type': 'application/x-git-upload-pack-advertisement' }

    node.origin.answer = (path) =>
      path === 'info/refs' ? new Response(refs, { headers }) : new Response('', { status })
  })

test.each([
  ['a rejected login', 'RepositoryUnavailable', ({ signIn }: Checkout) => signIn('expired')],
  ['a repository hidden from the login', 'RepositoryUnavailable', answers(404)],
  ['a forbidden repository', 'RepositoryUnavailable', answers(403)],
  ['access lost before the download', 'RepositoryUnavailable', refusesPack(404)],
  ['a failing server', 'RemoteUnavailable', answers(503)],
  ['a download that fails', 'RemoteUnavailable', refusesPack(503)],
  ['an unreachable network', 'RemoteUnavailable', ({ close }: Checkout) => close],
  [
    'a missing next branch',
    'RemoteBranchMissing',
    ({ upstream }: Checkout) =>
      git(upstream, ['branch', '-m', 'other']).pipe(
        Effect.andThen(git(upstream, ['update-server-info'])),
      ),
  ],
] as const)('a remote start tells apart %s: %s', (_, reason, prepare) =>
  run(
    Effect.gen(function* () {
      const node = yield* checkout

      yield* node.signIn('node-token')

      yield* prepare(node)

      expect((yield* Effect.flip(node.start())).reason).toBe(reason)
      expect(yield* git(node.project, ['for-each-ref'])).toBe('')
    }),
  ),
)

const keys = (setting: string) => [
  `http.${setting}`,
  `http.https://github.com.${setting}`,
  `http.https://github.com/team/atlas.git.${setting}`,
  `http.https://github.com/team/atlas.git/.${setting}`,
]

test.each(keys('sslVerify'))(
  'an untrusted certificate never receives the login despite %s',
  (key) =>
    run(
      Effect.gen(function* () {
        const { project, configure, signIn, start, requests, helperCalls } = yield* checkout

        yield* signIn('node-token')

        yield* git(project, ['config', '--unset', 'http.sslCAInfo'])

        yield* configure(key, 'false')

        expect((yield* Effect.flip(start())).reason).toBe('RemoteUnavailable')
        expect(requests).toEqual([])
        expect(yield* helperCalls).toBe(0)
      }),
    ),
)

test.each(keys('followRedirects'))('a redirect never leaves the origin despite %s', (key) =>
  run(
    Effect.gen(function* () {
      const node = yield* checkout

      yield* node.signIn('node-token')

      yield* node.configure(key, 'true')

      yield* answers(302, { location: 'https://www.github.com/team/atlas.git/info/refs' })(node)

      expect((yield* Effect.flip(node.start())).reason).toBe('RemoteUnavailable')
      expect(new Set(node.hosts)).toEqual(new Set(['github.com:443']))
    }),
  ),
)

test('a credential that Git on the node already has takes precedence over gh', () =>
  run(
    Effect.gen(function* () {
      const { configure, signIn, start, origin, first, helperCalls } = yield* checkout

      origin.token = 'helper-token'

      yield* signIn('other-login')

      yield* configure(
        'credential.helper',
        String.raw`!f() { test "$1" = get && printf "username=x-access-token\npassword=helper-token\n"; }; f`,
      )

      expect(yield* start()).toBe(first)
      expect(yield* helperCalls).toBe(0)
    }),
  ))

test.each([
  ['tells Git to quit', '!echo quit=1 #'],
  ['fails', '!false #'],
  ['fails after an unfinished line', '!printf broken >&2; false #'],
  ['is not installed', 'missing'],
  ['knows only the user', '!echo username=someone #'],
])('a node helper that %s keeps the gh login out of the single fetch', (_, helper) =>
  run(
    Effect.gen(function* () {
      const { configure, signIn, start, requests, helperCalls } = yield* checkout

      yield* signIn('node-token')

      yield* configure('credential.helper', helper)

      expect((yield* Effect.flip(start())).reason).toBe('RepositoryUnavailable')
      expect(requests).toEqual(['refused'])
      expect(yield* helperCalls).toBe(0)
    }),
  ),
)

test.each([
  ['is empty', ''],
  ['has nothing for GitHub', '!true #'],
])('a node helper that %s leaves the login to gh', (_, helper) =>
  run(
    Effect.gen(function* () {
      const { configure, signIn, start, first, helperCalls } = yield* checkout

      yield* signIn('node-token')

      yield* configure('credential.helper', helper)

      expect(yield* start()).toBe(first)
      expect(yield* helperCalls).toBe(1)
    }),
  ),
)

test.each([
  ['no helper', undefined],
  ['an empty helper', ''],
  ['a helper that has nothing for GitHub', '!true #'],
])('with prompts turned off in the node configuration, %s leaves the login to gh', (_, helper) =>
  run(
    Effect.gen(function* () {
      const { project, configure, signIn, start, first, requests, helperCalls } = yield* checkout

      yield* signIn('node-token')

      yield* configure('credential.interactive', 'false')

      if (helper !== undefined) {
        yield* configure('credential.helper', helper)
      }

      const before = yield* git(project, ['config', '--list', '--local'])

      expect(yield* start()).toBe(first)
      expect(requests).toEqual(['refused', 'authorized'])
      expect(yield* helperCalls).toBe(1)
      expect(yield* git(project, ['config', '--list', '--local'])).toBe(before)
    }),
  ),
)

test.each([
  ['a helper that tells Git to quit', 'credential.helper', '!echo quit=1 #'],
  ['a helper that fails', 'credential.helper', '!false #'],
  ['a helper that knows only the user', 'credential.helper', '!echo username=someone #'],
  ['a helper that knows only the password', 'credential.helper', '!echo password=partial #'],
  ['a configured user without a credential', 'credential.username', 'someone'],
])('with prompts turned off in the node configuration, %s keeps gh out', (_, key, value) =>
  run(
    Effect.gen(function* () {
      const { configure, signIn, start, requests, helperCalls } = yield* checkout

      yield* signIn('node-token')

      yield* configure('credential.interactive', 'false')

      yield* configure(key, value)

      expect((yield* Effect.flip(start())).reason).toBe('RepositoryUnavailable')
      expect(requests).toEqual(['refused'])
      expect(yield* helperCalls).toBe(0)
    }),
  ),
)

test('with prompts turned off, a credential of the node is used once and gh is not asked', () =>
  run(
    Effect.gen(function* () {
      const { configure, signIn, start, origin, first, requests, helperCalls } = yield* checkout

      origin.token = 'helper-token'

      yield* signIn('other-login')

      yield* configure('credential.interactive', 'false')

      yield* configure(
        'credential.helper',
        String.raw`!printf "username=x-access-token\npassword=helper-token\n" #`,
      )

      expect(yield* start()).toBe(first)
      expect(requests).toEqual(['refused', 'authorized'])
      expect(yield* helperCalls).toBe(0)
    }),
  ))

test('a public repository starts without a login even when the node helper tells Git to quit', () =>
  run(
    Effect.gen(function* () {
      const { configure, start, origin, first, requests, helperCalls } = yield* checkout

      origin.token = undefined

      yield* configure('credential.helper', '!echo quit=1 #')

      expect(yield* start()).toBe(first)
      expect(requests).toEqual(['authorized'])
      expect(yield* helperCalls).toBe(0)
    }),
  ))

const usesGitHubLogin = ({ config }: Effect.Success<ReturnType<typeof remoteStartAccess>>) =>
  config.some(([, value]) => value.includes('gh auth'))

test('a credential check that cannot start or finish does not switch to gh', () =>
  run(
    Effect.gen(function* () {
      const { home, project, url, configure } = yield* checkout
      const origin = Redacted.make(url)
      const started = join(home, 'started')

      expect(usesGitHubLogin(yield* remoteStartAccess(project, origin))).toBe(true)
      expect(usesGitHubLogin(yield* remoteStartAccess(join(home, 'gone'), origin))).toBe(false)

      yield* Effect.promise(() => Bun.$`/usr/bin/mkfifo ${started}`.quiet())

      yield* configure('credential.helper', `!echo started > '${started}'; exec sleep 30 #`)

      const access = yield* remoteStartAccess(project, origin).pipe(
        Effect.forkChild({ startImmediately: true }),
      )

      yield* Effect.promise(() => Bun.$`/bin/cat ${started}`.quiet())

      yield* TestClock.adjust('15 seconds')

      expect(usesGitHubLogin(yield* Fiber.join(access))).toBe(false)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('neither the check nor the fetch can prompt through askpass or Git Credential Manager', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { home, configure, signIn, start, first } = yield* checkout
      const prompted = join(home, 'prompted')
      const askpass = join(home, 'askpass')
      const manager = join(home, 'manager')

      yield* signIn('node-token')

      yield* fs.writeFileString(askpass, `#!/bin/sh\ntouch '${prompted}'\necho node\n`, {
        mode: 0o700,
      })

      yield* environment({ GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, GCM_INTERACTIVE: 'always' })

      yield* configure('core.askPass', askpass)

      yield* configure('credential.helper', `!echo "$GCM_INTERACTIVE" >> '${manager}' #`)

      expect(yield* start()).toBe(first)
      expect(yield* fs.exists(prompted)).toBe(false)
      expect(yield* fs.readFileString(manager)).toBe('never\n')
    }),
  ))

test('the gh login never reaches a credential store that the node configured', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { home, url, configure, signIn, start, first } = yield* checkout
      const store = join(home, 'credentials')

      yield* signIn('node-token')

      yield* configure('credential.helper', `store --file=${store}`)

      yield* configure(`credential.${url}.helper`, `store --file=${store}`)

      expect(yield* start()).toBe(first)
      expect(yield* fs.exists(store)).toBe(false)
    }),
  ))

test('only a remote start from the exact GitHub host asks gh for a login', () =>
  run(
    Effect.gen(function* () {
      const { project, signIn, start, source, requests, helperCalls } = yield* checkout

      yield* signIn('node-token')

      expect((yield* Effect.flip(start('https://www.github.com/team/atlas.git'))).reason).toBe(
        'RepositoryUnavailable',
      )

      expect((yield* Effect.flip(fetchCheckoutBranch(project, 'next', source()))).reason).toBe(
        'RemoteUnavailable',
      )

      expect(requests).toEqual(['refused', 'refused'])
      expect(yield* helperCalls).toBe(0)
    }),
  ))

const ssh = Effect.fnUntraced(function* (body: string) {
  const fs = yield* FileSystem.FileSystem
  const node = yield* checkout
  const command = join(node.home, 'ssh')

  yield* fs.writeFileString(command, `#!/bin/sh\n${body}\nexit 255\n`, { mode: 0o700 })

  yield* node.configure('core.sshCommand', command)

  return { ...node, failure: Effect.flip(node.start('git@github.com:team/atlas.git')) }
})

test.each([
  ['git@github.com: Permission denied (publickey).', 'RepositoryUnavailable'],
  ['ERROR: Repository not found.', 'RepositoryUnavailable'],
  ['Host key verification failed.', 'RemoteUnavailable'],
  ['ssh: connect to host github.com port 22: Network is unreachable', 'RemoteUnavailable'],
] as const)('SSH reports %s as %s', (message, reason) =>
  run(
    Effect.gen(function* () {
      const { failure } = yield* ssh(`echo '${message}' >&2`)

      expect((yield* failure).reason).toBe(reason)
    }),
  ),
)

test('the private origin never runs an inherited transport and restores it afterwards', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const escaped = join(directory, 'escaped')
      const sentinel = join(directory, 'sentinel')
      const names = ['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_ASKPASS', 'GIT_PROXY_COMMAND']

      yield* fs.writeFileString(sentinel, `#!/bin/sh\ntouch '${escaped}'\nexit 1\n`, {
        mode: 0o700,
      })

      yield* environment(Object.fromEntries(names.map((name) => [name, sentinel])))

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { failure, start } = yield* ssh('echo "ERROR: Repository not found." >&2')

          expect((yield* failure).reason).toBe('RepositoryUnavailable')
          expect((yield* Effect.flip(start())).reason).toBe('RepositoryUnavailable')
        }),
      )

      expect(yield* fs.exists(escaped)).toBe(false)
      expect(names.map((name) => process.env[name])).toEqual(names.map(() => sentinel))
    }),
  ))
