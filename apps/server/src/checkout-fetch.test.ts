import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Fiber, FileSystem, Redacted } from 'effect'

import { fetchCheckoutBranch, fetchSource } from './checkout-fetch.ts'
import { git } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'
import { commit } from './worktree-placement.fixture.ts'

test('fetch uses the reviewed endpoint after the remote and URL rewrites change', async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()
      const reviewed = join(project, 'reviewed')

      yield* git(project, ['init', '--quiet', '--initial-branch=main'])

      yield* git(project, ['init', '--quiet', '--initial-branch=main', reviewed])

      yield* git(reviewed, [...commit, '--allow-empty', '-m', 'Reviewed'])

      const head = yield* git(reviewed, ['rev-parse', 'HEAD'])

      yield* git(project, ['config', `url.${reviewed}.insteadOf`, 'original:'])

      yield* git(project, ['remote', 'add', 'origin', 'original:'])

      const source = yield* fetchSource(project)

      if (!source) {
        return yield* Effect.die('Expected a fetch source')
      }

      expect(JSON.stringify(source)).not.toContain(reviewed)

      yield* git(project, ['remote', 'set-url', 'origin', project])

      yield* git(project, ['config', `url.${project}.insteadOf`, reviewed])

      yield* fetchCheckoutBranch(project, 'main', source)

      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/main'])).toBe(head)
    }),
  )
})

const repositories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const project = yield* fs.makeTempDirectoryScoped()
  const upstream = join(project, 'upstream')

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, ['init', '--quiet', '--initial-branch=main', upstream])

  return { fs, project, upstream }
})

test('fetch follows a branch that was force-pushed after the last fetch', async () => {
  await run(
    Effect.gen(function* () {
      const { project, upstream } = yield* repositories

      yield* git(upstream, [...commit, '--allow-empty', '-m', 'Original'])

      const source = { remote: 'origin', url: Redacted.make(upstream) }

      yield* git(project, ['config', 'fetch.showForcedUpdates', 'true'])

      yield* fetchCheckoutBranch(project, 'main', source)

      yield* git(upstream, [...commit, '--amend', '--allow-empty', '-m', 'Rewritten'])

      const rewritten = yield* git(upstream, ['rev-parse', 'HEAD'])

      expect(yield* fetchCheckoutBranch(project, 'main', source)).toBe(rewritten)

      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/main'])).toBe(rewritten)
    }),
  )
})

test('fetch leaves the local branch behind a symbolic tracking ref alone', async () => {
  await run(
    Effect.gen(function* () {
      const { project, upstream } = yield* repositories

      yield* git(project, [...commit, '--allow-empty', '-m', 'Local'])

      const local = yield* git(project, ['rev-parse', 'HEAD'])

      yield* git(project, ['symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/main'])

      yield* git(upstream, [...commit, '--allow-empty', '-m', 'Upstream'])

      const head = yield* git(upstream, ['rev-parse', 'HEAD'])

      yield* fetchCheckoutBranch(project, 'main', {
        remote: 'origin',
        url: Redacted.make(upstream),
      })

      expect(yield* git(project, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(
        `refs/heads/main ${local}\nrefs/remotes/origin/main ${head}`,
      )
    }),
  )
})

test('fetch keeps a newer commit that another fetch published in the meantime', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, project, upstream } = yield* repositories
      const earlier = join(project, 'earlier')
      const transport = join(project, 'transport')

      yield* git(project, ['config', 'protocol.ext.allow', 'always'])

      yield* git(upstream, [...commit, '--allow-empty', '-m', 'First'])

      yield* git(project, ['clone', '--quiet', upstream, earlier])

      yield* git(upstream, [...commit, '--allow-empty', '-m', 'Second'])

      const newest = yield* git(upstream, ['rev-parse', 'HEAD'])

      yield* git(project, ['fetch', '--quiet', '--no-write-fetch-head', upstream, 'main'])

      yield* fs.writeFileString(
        transport,
        `#!/bin/sh
if mkdir '${transport}.used' 2>/dev/null; then
  git -C '${project}' update-ref refs/remotes/origin/main ${newest}
  exec git upload-pack '${earlier}'
fi
exec git upload-pack '${upstream}'
`,
      )

      yield* fs.chmod(transport, 0o755)

      yield* fetchCheckoutBranch(project, 'main', {
        remote: 'origin',
        url: Redacted.make(`ext::${transport}`),
      })

      expect(yield* git(project, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(
        `refs/remotes/origin/main ${newest}`,
      )
    }),
  )
})

const staleTracking = Effect.gen(function* () {
  const { project, upstream } = yield* repositories

  yield* git(upstream, [...commit, '--allow-empty', '-m', 'First'])

  const source = { remote: 'origin', url: Redacted.make(upstream) }
  const first = yield* fetchCheckoutBranch(project, 'main', source)

  yield* git(upstream, [...commit, '--allow-empty', '-m', 'Second'])

  return { project, source, first }
})

test('a denied update keeps the tracking branch at its last commit', async () => {
  await run(
    Effect.gen(function* () {
      const { project, source, first } = yield* staleTracking

      const denied = yield* fetchCheckoutBranch(project, 'main', source, () =>
        Effect.fail(new WorkspaceError({ reason: 'Unauthorized' })),
      ).pipe(Effect.flip)

      expect(denied.reason).toBe('Unauthorized')

      expect(yield* git(project, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(
        `refs/remotes/origin/main ${first}`,
      )
    }),
  )
})

const blockTrackingUpdates = Effect.fnUntraced(function* (project: string) {
  const fs = yield* FileSystem.FileSystem
  const entered = join(project, 'entered')
  const release = join(project, 'release')

  yield* Effect.promise(() => Bun.spawn(['mkfifo', entered, release]).exited)

  yield* fs.writeFileString(
    join(project, '.git', 'hooks', 'reference-transaction'),
    `#!/bin/sh
grep -q refs/remotes/ || exit 0
echo $PPID > '${entered}'
read line < '${release}'
`,
    { mode: 0o755 },
  )

  yield* Effect.addFinalizer(() =>
    Effect.ignore(fs.writeFileString(release, 'go\n', { flag: 'r+' })),
  )

  return fs.readFileString(entered)
})

test('an interrupted update ends its Git process before the fetch ends', async () => {
  await run(
    Effect.gen(function* () {
      const { project, source, first } = yield* staleTracking
      const entered = yield* blockTrackingUpdates(project)
      const fetch = yield* Effect.forkChild(fetchCheckoutBranch(project, 'main', source))
      const writer = Number(yield* entered)

      expect(process.kill(writer, 0)).toBe(true)

      yield* Fiber.interrupt(fetch)

      expect(() => process.kill(writer, 0)).toThrow('ESRCH')
      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/main'])).toBe(first)
    }),
  )
})

test('a remote start cannot fetch over a file transport even when Git allows it locally', () =>
  run(
    Effect.gen(function* () {
      const { project, upstream } = yield* repositories

      yield* git(upstream, [...commit, '--allow-empty', '-m', 'Local'])

      const request = fetchCheckoutBranch(
        project,
        'main',
        {
          remote: 'origin',
          url: Redacted.make(upstream),
        },
        undefined,
        () => Effect.void,
      )

      expect((yield* Effect.flip(request)).reason).toBe('RemoteUnavailable')
      expect(yield* git(project, ['for-each-ref'])).toBe('')
    }),
  ))
