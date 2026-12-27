import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { GitHubStatus } from '@harness/contracts/github-connection'
import { Effect, Layer, Stream } from 'effect'

import { running } from './child-processes.test-utils.ts'
import { GitHubConnection, listForGitHubLogin } from './github-connection.ts'
import { withGitHubStub } from './github-stub.test-utils.ts'

const stub = `#!/bin/sh
dir="$(dirname "$0")"
[ "$1" = --version ] && { echo "gh version $(cat "$dir/version") (2025-01-01)"; exit 0; }
[ "$1" = auth ] && [ "$2" != status ] && echo "$*" > "$dir/args"
[ "$2" = status ] && [ -f "$dir/version" ] && { echo "unknown flag: --json" >&2; exit 1; }
case "$2" in
  refresh)
    [ -f "$dir/switched.json" ] && cp "$dir/switched.json" "$dir/status.json"
    printf '! One-time code (85F1-5A78) copied to clipboard\\n' >&2
    printf 'Open this URL to continue in your web browser: https://github.com/login/device\\n' >&2
    [ -f "$dir/switched.json" ] && exec sleep 30
    cp "$dir/login.json" "$dir/status.json"
    ;;
  status) cat "$dir/status.json" ;;
  login)
    [ -f "$dir/hang" ] && echo $$ > "$dir/pid"
    printf '\\n! One-time code (85F1-5A78) copied to clipboard\\n' >&2
    printf 'Open this URL to continue in your web browser: https://github.com/login/device\\n' >&2
    if [ -f "$dir/hang" ]; then exec sleep 30; fi
    [ -f "$dir/login.json" ] || exit 1
    cp "$dir/login.json" "$dir/status.json"
    printf '✓ Authentication complete.\\n✓ Logged in as %s\\n' "$(cat "$dir/login-as")" >&2
    ;;
esac
`

const account = (login: string, state: string) =>
  JSON.stringify({
    hosts: {
      'github.com': [{ state, active: true, host: 'github.com', login, tokenSource: 'keyring' }],
    },
  })

const withStub = <A>(
  files: Readonly<Record<string, string>>,
  run: (command: string) => Promise<A>,
) => withGitHubStub(stub, files, ({ command }) => run(command))

const observe = (command: string) =>
  Effect.gen(function* () {
    const github = yield* GitHubConnection
    const before = yield* github.status

    const signIn = yield* Stream.runCollect(github.connect).pipe(
      Effect.match({ onSuccess: (events) => events, onFailure: ({ reason }) => reason }),
    )

    return { before, signIn, after: yield* github.status }
  }).pipe(
    Effect.provide(GitHubConnection.make(command).pipe(Layer.provide(BunServices.layer))),
    Effect.runPromise,
  )

test('withholds lists when the CLI login changes or expires during pagination', async () => {
  const ana = GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })
  let current: GitHubStatus = ana

  const listed = (after: GitHubStatus) =>
    listForGitHubLogin(
      Effect.sync(() => current),
      (login) =>
        Effect.sync(() => {
          expect(login).toBe('ana')

          current = after

          return ['private-team']
        }),
    )({ login: 'ana' })

  await Effect.gen(function* () {
    const changed = yield* listed(
      GitHubStatus.cases.SignedIn.make({ login: 'ben', ready: true }),
    ).pipe(Effect.flip)

    expect(changed.reason).toBe('InvalidAccount')

    current = ana

    const expired = yield* listed(
      GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: false }),
    ).pipe(Effect.flip)

    expect(expired.reason).toBe('InvalidAccount')
    expect(yield* listed(ana)).toEqual(['private-team'])
  }).pipe(Effect.runPromise)
})

test('connects GitHub through the gh device sign-in and reads the new login', async () => {
  const observed = await withStub(
    {
      'status.json': JSON.stringify({ hosts: {} }),
      'login.json': account('octocat', 'success'),
      'login-as': 'octocat',
    },
    observe,
  )

  expect(observed).toEqual({
    before: { _tag: 'SignedOut' },
    signIn: [
      { _tag: 'Prompted', url: 'https://github.com/login/device', code: '85F1-5A78' },
      { _tag: 'SignedIn', login: 'octocat' },
    ],
    after: { _tag: 'SignedIn', login: 'octocat', ready: true },
  })
})

test('reports an expired login and a failed sign-in', async () => {
  const observed = await withStub({ 'status.json': account('octocat', 'error') }, observe)

  expect(observed).toEqual({
    before: { _tag: 'SignedIn', login: 'octocat', ready: false },
    signIn: 'Unavailable',
    after: { _tag: 'SignedIn', login: 'octocat', ready: false },
  })
})

test('fails a sign-in whose login is not the ready active account', async () => {
  const signIns = await Promise.all(
    [
      { login: account('octocat', 'error'), as: 'octocat' },
      { login: account('octocat', 'success'), as: 'hubot' },
    ].map(({ login, as }) =>
      withStub(
        {
          'status.json': JSON.stringify({ hosts: {} }),
          'login.json': login,
          'login-as': as,
        },
        observe,
      ),
    ),
  )

  expect(signIns.map(({ signIn }) => signIn)).toEqual(['Unavailable', 'Unavailable'])
})

test('stops the gh sign-in when the stream closes after the prompt', async () => {
  const observed = await withStub(
    { 'status.json': JSON.stringify({ hosts: {} }), hang: '' },
    async (command) => {
      const prompts = await Effect.gen(function* () {
        return yield* Stream.runCollect((yield* GitHubConnection).connect.pipe(Stream.take(1)))
      }).pipe(
        Effect.provide(GitHubConnection.make(command).pipe(Layer.provide(BunServices.layer))),
        Effect.runPromise,
      )

      const pid = Number(await Bun.file(join(command, '..', 'pid')).text())

      return { prompts: prompts.map(({ _tag }) => _tag), exited: !running(pid) }
    },
  )

  expect(observed).toEqual({ prompts: ['Prompted'], exited: true })
})

test('reports a missing gh executable', async () => {
  const status = await Effect.gen(function* () {
    return yield* (yield* GitHubConnection).status
  }).pipe(
    Effect.provide(
      GitHubConnection.make(join(tmpdir(), 'harness-missing-gh', 'gh')).pipe(
        Layer.provide(BunServices.layer),
      ),
    ),
    Effect.runPromise,
  )

  expect(status).toEqual({ _tag: 'Missing' })
})

test('names a gh that is too old to report its sign-in', async () => {
  const observed = await withStub({ version: '2.80.0' }, observe)

  expect(observed.before).toEqual({ _tag: 'Outdated', version: '2.80.0', minimum: '2.81.0' })
})

const scoped = (scopes: string, tokenSource = 'keyring', login = 'ana') =>
  JSON.stringify({
    hosts: {
      'github.com': [{ state: 'success', active: true, login, tokenSource, scopes }],
    },
  })

test.each([
  ['gist, admin:org, repo', ['workflow']],
  ['gist', ['repo', 'read:org', 'workflow']],
])('grants every permission missing from %s', async (scopes, missing) => {
  const observed = await withStub(
    { 'status.json': scoped(scopes), 'login.json': scoped('gist, repo, read:org, workflow') },
    async (command) => {
      const signIn = await Effect.gen(function* () {
        const github = yield* GitHubConnection
        const before = yield* github.status
        const events = yield* Stream.runCollect(github.grant('ana'))

        return { before, events, after: yield* github.status }
      }).pipe(
        Effect.provide(GitHubConnection.make(command).pipe(Layer.provide(BunServices.layer))),
        Effect.runPromise,
      )

      return { ...signIn, args: await Bun.file(join(command, '..', 'args')).text() }
    },
  )

  expect(observed).toEqual({
    before: expect.objectContaining({ login: 'ana', ready: true, missingScopes: missing }),
    events: [
      { _tag: 'Prompted', url: 'https://github.com/login/device', code: '85F1-5A78' },
      { _tag: 'SignedIn', login: 'ana' },
    ],
    after: { _tag: 'SignedIn', login: 'ana', ready: true },
    args: `auth refresh --scopes ${missing.join(',')} --hostname github.com\n`,
  })
})

const refusedGrant = (files: Readonly<Record<string, string>>) =>
  withStub(files, async (command) => {
    const reason = await Effect.gen(function* () {
      return yield* Stream.runCollect((yield* GitHubConnection).grant('ana'))
    }).pipe(
      Effect.flip,
      Effect.map((error) => error.reason),
      Effect.provide(GitHubConnection.make(command).pipe(Layer.provide(BunServices.layer))),
      Effect.runPromise,
    )

    return { reason, refreshed: await Bun.file(join(command, '..', 'args')).exists() }
  })

test('refuses a grant when another login is active or gh does not own the token', async () => {
  const refused = { reason: 'InvalidAccount', refreshed: false } as const

  expect(await refusedGrant({ 'status.json': scoped('repo', 'keyring', 'bia') })).toEqual(refused)

  expect(await refusedGrant({ 'status.json': scoped('repo', 'GH_TOKEN') })).toEqual(refused)
})

test('withholds the code when the login changes while gh starts the refresh', async () => {
  expect(
    await refusedGrant({
      'status.json': scoped('repo'),
      'switched.json': scoped('repo', 'keyring', 'bia'),
    }),
  ).toMatchObject({ refreshed: true })
})
