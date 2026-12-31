import { expect, test } from 'bun:test'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'

import { running } from './child-processes.test-utils.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { withGitHubStub } from './github-stub.test-utils.ts'
import { ProjectFolders, localProjectFolders } from './project-folders.ts'

const stub = `#!/bin/sh
dir="$(dirname "$0")"
case "$1" in
  auth)
    [ "$2" = token ] && [ "$3" = --hostname ] && [ "$4" = github.com ] || exit 1
    if [ -f "$dir/active" ]; then cat "$dir/active"; else echo fixture-ana; fi
    ;;
  api)
    case "$GH_TOKEN" in
      fixture-ana) login=ana ;;
      fixture-ben) login=ben ;;
      *) exit 1 ;;
    esac
    if [ "$4" = user ]; then
      if [ -f "$dir/switch" ]; then echo fixture-ben > "$dir/active"; fi
      printf '{"login":"%s"}' "$login"
      exit 0
    fi
    [ "$login" = ana ] || exit 1
    if [ ! -f "$dir/stable" ]; then echo fixture-ben > "$dir/active"; fi
    page=1
    for argument in "$@"; do
      case "$argument" in page=*) page="\${argument#page=}" ;; esac
    done
    if [ "$4" = search/repositories ]; then
      case "$*" in
        *"q=atlas in:name user:team is:private fork:true"*) cat "$dir/private-$page.json" ;;
        *"q=atlas in:name user:team is:public fork:true"*) cat "$dir/public-$page.json" ;;
        *) exit 1 ;;
      esac
      exit 0
    fi
    if [ "$4" = repos/team/atlas ]; then cat "$dir/exact.json"; exit 0; fi
    if [ -f "$dir/browse" ]; then
      case "$*" in *"per_page=30"*) ;; *) exit 1 ;; esac
    fi
    resource=repos
    if [ "$4" = user/orgs ]; then resource=orgs; fi
    if [ -f "$dir/$resource-$page.json" ]; then cat "$dir/$resource-$page.json"; else cat "$dir/$resource.json"; fi
    ;;
  repo)
    [ "$GH_TOKEN" = fixture-ana ] && [ "$GIT_ALLOW_PROTOCOL" = https ] || exit 1
    [ "$3" = https://github.com/octocat/ledger.git ] || exit 1
    case "$*" in *fixture-ana*) exit 1 ;; esac
    target="$4"
    if [ -f "$dir/hang" ]; then
      sleep 30 &
      printf '%s' "$!" > "$dir/child"
    fi
    printf 'Cloning into %s...\\n' "$target" >&2
    printf 'Receiving objects:  10%% (1/10)\\rReceiving objects:  60%% (6/10)\\r' >&2
    printf 'Receiving objects: 100%% (10/10), done.\\n' >&2
    if [ -f "$dir/hang" ]; then wait; fi
    if [ -f "$dir/diagnostic" ]; then
      printf 'fatal: rejected fixture-ana\\n' >&2
      exit 1
    fi
    if [ -f "$dir/fail" ]; then
      printf 'remote: Repository not found.\\nfatal: repository not found\\n' >&2
      exit 128
    fi
    printf 'cloned' > "$target/README.md"
    ;;
esac
`

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

const withRepositories = <A>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => Effect.Effect<A, unknown, GitHubRepositories | ProjectFolders>,
) =>
  withGitHubStub(stub, files, ({ directory, command }) => {
    const catalog = threadCatalogLayer(join(directory, 'threads.sqlite'))

    const folders = localProjectFolders([]).pipe(Layer.provide([catalog, BunServices.layer]))

    const layer = Layer.mergeAll(
      GitHubRepositories.make(command, directory).pipe(
        Layer.provide([folders, catalog, BunServices.layer]),
      ),
      folders,
    )

    return run(directory).pipe(Effect.provide(layer), Effect.runPromise)
  })

const row = (owner: string, name: string, pushed: string | null) => ({
  name,
  owner: { login: owner },
  private: owner !== 'octocat',
  language: 'TypeScript',
  pushed_at: pushed,
})

test('lists repositories and marks the one that an added project tracks', async () => {
  const repositories = await withRepositories(
    {
      stable: '',
      'repos.json': JSON.stringify([
        row('equipe-tech', 'serra-corretora', '2026-12-01T10:00:00Z'),
        row('octocat', '.github', null),
        row('octocat', '-flag', null),
      ]),
    },
    (directory) =>
      Effect.gen(function* () {
        const project = join(directory, 'serra')
        const nested = join(project, 'docs')
        const mirror = join(directory, 'mirror')

        yield* Effect.promise(() => mkdir(nested, { recursive: true }))

        yield* Effect.promise(() => mkdir(mirror))

        yield* Effect.promise(() =>
          Bun.$`git init -q && git remote add origin git@github.com:Equipe-Tech/Serra-Corretora.git`
            .cwd(project)
            .quiet(),
        )

        yield* Effect.promise(() =>
          Bun.$`git init -q && git remote add origin https://notgithub.com/octocat/.github.git`
            .cwd(mirror)
            .quiet(),
        )

        const folders = yield* ProjectFolders

        yield* folders.add(nested)

        yield* folders.add(project)

        yield* folders.add(mirror)

        const repositories = yield* GitHubRepositories

        const first = yield* repositories.list()
        const choice = { owner: 'equipe-tech', name: 'serra-corretora', path: project }

        expect(yield* repositories.checkOrigin(choice)).toBe(true)

        yield* Effect.promise(() =>
          Bun.$`git remote set-url origin https://github.com/octocat/.github.git`
            .cwd(project)
            .quiet(),
        )

        expect(yield* repositories.checkOrigin(choice)).toBe(false)

        const next = yield* repositories.list()

        expect(next.repositories.map(({ project }) => project?.name ?? null)).toEqual([
          null,
          'serra',
        ])

        return first.repositories
      }),
  )

  expect(
    repositories.map(({ owner, name, pushedAt, project }) => ({
      owner,
      name,
      pushedAt,
      project: project?.name ?? null,
    })),
  ).toEqual([
    {
      owner: 'equipe-tech',
      name: 'serra-corretora',
      pushedAt: Date.parse('2026-12-01T10:00:00Z'),
      project: 'serra',
    },
    { owner: 'octocat', name: '.github', pushedAt: null, project: null },
  ])
})

const cloneLedger = (path: string) =>
  Effect.gen(function* () {
    const repositories = yield* GitHubRepositories

    return yield* Stream.runCollect(
      repositories.clone({ login: 'ana', owner: 'octocat', name: 'ledger', path }),
    )
  }).pipe(Effect.match({ onSuccess: (events) => events, onFailure: ({ reason }) => reason }))

const page = (count: number, prefix: string) =>
  JSON.stringify(
    Array.from({ length: count }, (_, index) => row('octocat', `${prefix}-${index}`, null)),
  )

test('reads just the requested recent page and indicates when scrolling can continue', async () => {
  const result = await withRepositories({ browse: '', 'repos-2.json': page(30, 'second') }, () =>
    Effect.flatMap(GitHubRepositories, (service) =>
      service.list({ login: 'ana', page: 2, search: '' }),
    ),
  )

  expect(result.repositories).toHaveLength(30)
  expect(result.repositories[0]?.name).toBe('second-0')
  expect(result.hasMore).toBe(true)
})

test('restricts remote search to the owner and includes private matches before public matches', async () => {
  const result = await withRepositories(
    {
      'private-1.json': JSON.stringify({
        total_count: 1,
        items: [row('team', 'atlas-private', null)],
      }),
      'public-1.json': JSON.stringify({ total_count: 25, items: [row('team', 'atlas', null)] }),
    },
    () =>
      Effect.flatMap(GitHubRepositories, (service) =>
        service.list({ login: 'ana', page: 1, search: 'atlas', owner: 'team' }),
      ),
  )

  expect(result.repositories.map(({ name }) => name)).toEqual(['atlas-private', 'atlas'])
  expect(result.hasMore).toBe(true)
})

test('returns the final public page after private search is exhausted', async () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    ...row('team', `atlas-${i + 16}`, null),
    private: false,
  }))

  const result = await withRepositories(
    {
      'private-2.json': JSON.stringify({ total_count: 1, items: [] }),
      'public-2.json': JSON.stringify({ total_count: 25, items }),
    },
    () =>
      Effect.flatMap(GitHubRepositories, (service) =>
        service.list({ login: 'ana', page: 2, search: 'atlas', owner: 'team' }),
      ),
  )

  expect(result.repositories.map(({ name }) => name)).toEqual([
    'atlas-16',
    'atlas-17',
    'atlas-18',
    'atlas-19',
    'atlas-20',
    'atlas-21',
    'atlas-22',
    'atlas-23',
    'atlas-24',
    'atlas-25',
  ])

  expect(result.hasMore).toBe(false)
})

test('looks up a pasted repository outside the recent pages directly', async () => {
  const result = await withRepositories(
    {
      'exact.json': JSON.stringify(row('team', 'atlas', null)),
    },
    () =>
      Effect.flatMap(GitHubRepositories, (service) =>
        service.list({ login: 'ana', page: 1, search: 'team/atlas' }),
      ),
  )

  expect(result.repositories.map(({ name }) => name)).toEqual(['atlas'])
  expect(result.hasMore).toBe(false)
})

test('returns no match for a pasted repository outside the requested owner', async () => {
  const result = await withRepositories(
    { 'exact.json': JSON.stringify(row('team', 'atlas', null)) },
    () =>
      Effect.flatMap(GitHubRepositories, (service) =>
        service.list({ login: 'ana', page: 1, search: 'team/atlas', owner: 'another' }),
      ),
  )

  expect(result.repositories).toEqual([])
  expect(result.hasMore).toBe(false)
})

test('reads repositories through the short page with the same verified credential across a switch', async () => {
  const names = await withRepositories(
    { 'repos-1.json': page(100, 'first'), 'repos-2.json': page(1, 'second') },
    () =>
      Effect.gen(function* () {
        const repositories = yield* GitHubRepositories

        return (yield* repositories.list('ana')).repositories.map(({ name }) => name)
      }),
  )

  expect(names).toHaveLength(101)

  expect(names.at(-1)).toBe('second-0')
})

const organizationPage = (count: number, page: number) =>
  JSON.stringify(Array.from({ length: count }, (_, index) => ({ login: `org-${page}-${index}` })))

test('keeps the verified credential for organization pages past the repository page limit', async () => {
  const pages = Object.fromEntries(
    [1, 2, 3, 4, 5, 6].map((page) => [
      `orgs-${page}.json`,
      organizationPage(page < 6 ? 100 : 1, page),
    ]),
  )

  const organizations = await withRepositories(pages, () =>
    Effect.flatMap(GitHubRepositories, (repositories) => repositories.organizations('ana')),
  )

  expect(organizations).toHaveLength(501)

  expect(organizations.at(-1)).toBe('org-6-0')
})

test('rejects a different active credential before fetching private lists', async () => {
  const reasons = await withRepositories({ active: 'fixture-ben' }, () =>
    Effect.gen(function* () {
      const repositories = yield* GitHubRepositories
      const repos = yield* Effect.flip(repositories.list('ana'))
      const orgs = yield* Effect.flip(repositories.organizations('ana'))

      return [repos.reason, orgs.reason]
    }),
  )

  expect(reasons).toEqual(['InvalidAccount', 'InvalidAccount'])
})

test('rejects an account switch before reserving the clone destination', async () => {
  const result = await withRepositories({ active: 'fixture-ben' }, (directory) =>
    Effect.gen(function* () {
      const work = join(directory, 'work')
      const reason = yield* cloneLedger(join(work, 'ledger'))

      return { reason, reserved: yield* Effect.promise(() => exists(work)) }
    }),
  )

  expect(result).toEqual({ reason: 'InvalidAccount', reserved: false })
})

test('refuses to clone into the shared agents folder before reserving it', async () => {
  const result = await withRepositories({}, (directory) =>
    Effect.gen(function* () {
      const reason = yield* cloneLedger(join(directory, '.agents'))

      return { reason, reserved: yield* Effect.promise(() => exists(join(directory, '.agents'))) }
    }),
  )

  expect(result).toEqual({ reason: 'InvalidInput', reserved: false })
})

test('keeps the verified credential out of clone failure events', async () => {
  const events = await withRepositories({ diagnostic: '' }, (directory) =>
    cloneLedger(join(directory, 'ledger')),
  )

  expect(events).toContainEqual(expect.objectContaining({ _tag: 'Failed', left: false }))
  expect(JSON.stringify(events)).not.toContain('fixture-ana')
})

test('clones with the verified credential after a switch and adds the checkout as a project', async () => {
  const observed = await withRepositories({ switch: '' }, (directory) =>
    Effect.gen(function* () {
      const target = join(directory, 'work', 'ledger')
      const events = yield* cloneLedger(target)
      const readme = yield* Effect.promise(() => readFile(join(target, 'README.md'), 'utf8'))
      const { projects } = yield* (yield* ProjectFolders).newChat
      const work = yield* Effect.promise(() => readdir(join(directory, 'work')))
      const mode = (yield* Effect.promise(() => stat(target))).mode & 0o777

      return { events, readme, target, projects: projects.map(({ path }) => path), work, mode }
    }),
  )

  expect(observed.readme).toBe('cloned')

  expect(observed.projects).toEqual([observed.target])

  expect(observed.work).toEqual(['ledger'])

  expect(observed.mode).toBe(0o777 & ~process.umask())

  expect(observed.events).toEqual([
    { _tag: 'Cloning', phase: 'Receiving objects', percent: 10, done: 1, total: 10 },
    { _tag: 'Cloning', phase: 'Receiving objects', percent: 60, done: 6, total: 10 },
    { _tag: 'Cloning', phase: 'Receiving objects', percent: 100, done: 10, total: 10 },
    { _tag: 'Added', project: { name: 'ledger', path: observed.target } },
  ])
})

test('reports the git failure and removes the folder that the clone created', async () => {
  const observed = await withRepositories({ fail: '' }, (directory) =>
    Effect.gen(function* () {
      const target = join(directory, 'ledger')
      const events = yield* cloneLedger(target)

      return { events, left: yield* Effect.promise(() => exists(target)) }
    }),
  )

  expect(observed.left).toBe(false)

  expect(observed.events).toContainEqual({
    _tag: 'Failed',
    message: 'repository not found',
    left: false,
  })
})

test('stops gh and its git child and removes the partial folder when the client stops the clone', async () => {
  const observed = await withRepositories({ hang: '' }, (directory) =>
    Effect.gen(function* () {
      const target = join(directory, 'ledger')

      const repositories = yield* GitHubRepositories

      const first = yield* Stream.runCollect(
        repositories
          .clone({ login: 'ana', owner: 'octocat', name: 'ledger', path: target })
          .pipe(Stream.take(1)),
      )

      const child = Number(yield* Effect.promise(() => readFile(join(directory, 'child'), 'utf8')))

      return {
        first,
        left: yield* Effect.promise(() => readdir(directory)),
        running: running(child),
      }
    }),
  )

  expect(observed).toEqual({
    first: [{ _tag: 'Cloning', phase: 'Receiving objects', percent: 10, done: 1, total: 10 }],
    left: expect.not.arrayContaining([expect.stringMatching(/ledger/u)]),
    running: false,
  })
})

const stopDuringCleanup = (
  removal: 'Staging' | 'Target',
  whilePaused: (path: string) => Effect.Effect<unknown, unknown>,
) =>
  withGitHubStub(stub, { fail: '' }, ({ directory, command }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const reached = yield* Deferred.make<string>()
      const resume = yield* Deferred.make<void>()
      const target = join(directory, 'ledger')

      const pausing = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        remove: (path, options) => {
          const pause = Effect.andThen(Deferred.succeed(reached, path), Deferred.await(resume))

          const remove = fs.remove(path, options)

          if (path === target) {
            return removal === 'Target' ? Effect.andThen(remove, pause) : remove
          }

          return removal === 'Staging' ? Effect.andThen(pause, remove) : remove
        },
      })

      const catalog = threadCatalogLayer(join(directory, 'threads.sqlite'))
      const folders = localProjectFolders([]).pipe(Layer.provide([catalog, BunServices.layer]))

      const repositories = GitHubRepositories.make(command, directory).pipe(
        Layer.provide([folders, catalog, BunServices.layer, pausing]),
      )

      yield* Effect.gen(function* () {
        const clone = yield* Effect.forkChild(cloneLedger(target))

        yield* whilePaused(yield* Deferred.await(reached))

        const stop = yield* Effect.forkChild(Fiber.interrupt(clone), { startImmediately: true })

        yield* Deferred.succeed(resume, undefined)

        yield* Fiber.join(stop)
      }).pipe(Effect.provide(repositories))

      const names = yield* fs.readDirectory(directory)

      return names.filter((name) => name.includes('ledger'))
    }).pipe(Effect.provide(BunServices.layer), Effect.timeout('30 seconds'), Effect.runPromise),
  )

test('removes the staging and reserved folders when the client stops during a failed cleanup', async () => {
  const left = await stopDuringCleanup('Staging', (staging) =>
    Effect.promise(() => writeFile(join(staging, 'partial'), 'cloned')),
  )

  expect(left).toEqual([])
})

test('keeps the folder that another clone reserves after a stopped cleanup released it', async () => {
  const left = await stopDuringCleanup('Target', (target) => Effect.promise(() => mkdir(target)))

  expect(left).toEqual(['ledger'])
})
