import { expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { GitHubStatus } from '@harness/contracts/github-connection'
import { Effect, Layer, Stream } from 'effect'

import { running } from './child-processes.test-utils.ts'
import { GitHubConnection, listForGitHubLogin } from './github-connection.ts'

const stub = `#!/bin/sh
dir="$(dirname "$0")"
case "$2" in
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

const withStub = async <A>(
  files: Readonly<Record<string, string>>,
  run: (command: string) => Promise<A>,
) => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-gh-'))

  const command = join(directory, 'gh')

  try {
    await writeFile(command, stub)

    await chmod(command, 0o755)

    await Promise.all(
      Object.entries(files).map(([name, content]) => writeFile(join(directory, name), content)),
    )

    return await run(command)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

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
