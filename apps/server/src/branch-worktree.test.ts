import { expect, test } from 'bun:test'
import { basename, dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { GitHubRemote } from '@harness/contracts/github-links'
import { InputId } from '@harness/contracts/ids'
import { Checkout } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Exit, Fiber, FileSystem, Layer, Option, Schema, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { branchExists, git, localBranches } from './git-checkout.ts'
import { MentionSources, mentionSourcesLayer } from './mention-sources.ts'
import { projectBases } from './remote-base.ts'
import { archivedAndCleaned, run } from './scenario.test-utils.ts'
import { breakFileMonitor, commit, placement } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const reply = () => Stream.make(assistantText('Done.'), responseEnded())

const scenario = Effect.gen(function* () {
  const placed = yield* placement({ provider: scriptedProvider([reply, reply, reply]) })
  const { project, creation, execution, threads, request, fs } = placed
  const origin = join(dirname(project), 'origin.git')

  yield* git(project, ['init', '--quiet', '--bare', '--initial-branch=main', origin])

  yield* git(project, ['remote', 'add', 'origin', origin])

  const commitFile = Effect.fnUntraced(function* (branch: string, path: string, content: string) {
    const existing = yield* branchExists(project, branch)

    yield* git(project, ['switch', '--quiet', ...(existing ? [] : ['-c']), branch])

    yield* fs.makeDirectory(dirname(join(project, path)), { recursive: true })

    yield* fs.writeFileString(join(project, path), content)

    yield* git(project, ['add', path])

    yield* git(project, [...commit, '--quiet', '-m', path])

    const head = yield* git(project, ['rev-parse', 'HEAD'])

    yield* git(project, ['switch', '--quiet', 'main'])

    return head
  })

  const publishOnly = Effect.fnUntraced(function* (branch: string, path: string, content: string) {
    const head = yield* commitFile(branch, path, content)

    yield* git(project, ['push', '--quiet', 'origin', branch])

    yield* git(project, ['branch', '--quiet', '-D', branch])

    yield* git(project, ['update-ref', '-d', `refs/remotes/origin/${branch}`])

    return head
  })

  const start = (branch: string, inputId = branch, repository?: GitHubRemote) =>
    Effect.gen(function* () {
      const id = yield* creation.create({
        ...request,
        inputId: InputId.make(inputId),
        checkout: { _tag: 'BranchWorktree', branch, ...(repository && { repository }) },
      })

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      return { id, ...Option.getOrThrow(yield* threads.find(id)) }
    })

  const refused = (branch: string, inputId = branch, repository?: GitHubRemote) =>
    Effect.map(
      Effect.flip(start(branch, inputId, repository)),
      (error) => 'reason' in error && error.reason,
    )

  const worktrees = git(project, ['worktree', 'list', '--porcelain'])

  const addSshRemote = Effect.fnUntraced(function* (remote: string, repository: string) {
    const host = join(dirname(project), 'host')
    const bare = join(host, repository)
    const ssh = join(dirname(project), 'ssh.sh')

    yield* git(project, ['init', '--quiet', '--bare', '--initial-branch=main', bare])

    yield* fs.writeFileString(
      ssh,
      `#!/bin/sh\nfor last; do :; done\npath=\${last#*\\'}\nexec git-upload-pack "${host}\${path%\\'}"\n`,
      { mode: 0o755 },
    )

    yield* git(project, ['config', 'core.sshCommand', ssh])

    yield* git(project, ['config', 'ssh.variant', 'ssh'])

    yield* git(project, ['remote', 'add', remote, `ssh://git@github.com/${repository}`])

    return bare
  })

  const sources = Layer.build(
    mentionSourcesLayer(dirname(project)).pipe(
      Layer.provide([
        Layer.succeed(ThreadCatalog, threads),
        Layer.succeed(WorktreeReclaim, placed.reclaim),
        BunServices.layer,
      ]),
    ),
  ).pipe(Effect.map(Context.get(MentionSources)))

  return {
    ...placed,
    origin,
    commitFile,
    publishOnly,
    start,
    refused,
    worktrees,
    addSshRemote,
    sources,
  }
})

const gatedFetch = Effect.fnUntraced(function* (project: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = dirname(project)
  const entered = join(directory, 'fetch-entered')
  const release = join(directory, 'fetch-release')
  const script = join(directory, 'upload-pack.sh')

  yield* Effect.promise(() => Bun.spawn(['mkfifo', entered, release]).exited)

  yield* fs.writeFileString(
    script,
    `#!/bin/sh\necho > '${entered}'\nread line < '${release}'\nexec git-upload-pack "$@"\n`,
    { mode: 0o755 },
  )

  yield* git(project, ['config', 'remote.origin.uploadpack', script])

  yield* Effect.addFinalizer(() =>
    Effect.ignore(fs.writeFileString(release, 'go\n', { flag: 'r+' })),
  )

  return {
    entered: fs.readFileString(entered),
    release: fs.writeFileString(release, 'go\n'),
  }
})

test('fetches without holding the worktree lock and rechecks the branch under it', async () => {
  await run(
    Effect.gen(function* () {
      const { project, publishOnly, start, creation, request } = yield* scenario

      yield* git(project, ['push', '--quiet', 'origin', 'main'])

      yield* publishOnly('fix/remote', 'remote.txt', 'from origin')

      const fetch = yield* gatedFetch(project)
      const slow = yield* Effect.forkChild(start('fix/remote'))

      yield* fetch.entered

      yield* creation.create({
        ...request,
        inputId: InputId.make('meanwhile'),
        checkout: { _tag: 'NewWorktree', base: 'main' },
      })

      yield* git(project, ['branch', 'fix/remote', 'main'])

      yield* fetch.release

      const { cwd } = yield* Fiber.join(slow)

      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(
        yield* git(project, ['rev-parse', 'main']),
      )

      expect(yield* git(project, ['config', '--list'])).not.toContain('branch.fix/remote.')
    }),
  )
})

test('starts a new worktree from the fetched remote base and leaves the local base alone', async () => {
  await run(
    Effect.gen(function* () {
      const { project, commitFile, creation, request, threads, sources } = yield* scenario
      const local = yield* git(project, ['rev-parse', 'main'])
      const ahead = yield* commitFile('main', 'ahead.txt', 'from origin')

      yield* git(project, ['push', '--quiet', 'origin', 'main'])

      yield* git(project, ['reset', '--quiet', '--hard', local])

      yield* git(project, ['update-ref', 'refs/remotes/origin/main', local])

      yield* git(project, ['branch', 'unpublished'])

      const checkout = { _tag: 'NewWorktree', base: 'main', fromRemote: true } as const

      const id = yield* creation.create({
        ...request,
        inputId: InputId.make('from-remote'),
        checkout,
      })

      const { cwd } = Option.getOrThrow(yield* threads.find(id))

      const missing = yield* creation
        .create({
          ...request,
          inputId: InputId.make('unpublished'),
          checkout: { ...checkout, base: 'unpublished' },
        })
        .pipe(Effect.flip)

      const { searchFiles } = yield* sources

      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(ahead)
      expect(yield* git(project, ['rev-parse', 'main'])).toBe(local)
      expect(missing).toMatchObject({ reason: 'RemoteMissing' })

      expect(
        yield* searchFiles({ scope: { _tag: 'NewChat', project, checkout }, query: 'ahead' }),
      ).toEqual(['ahead.txt'])
    }),
  )
})

test('refuses a base that is deleted while its remote branch is fetched', async () => {
  await run(
    Effect.gen(function* () {
      const { project, creation, request } = yield* scenario
      const fs = yield* FileSystem.FileSystem
      const transport = join(dirname(project), 'delete-base')
      const origin = yield* git(project, ['remote', 'get-url', 'origin'])

      yield* git(project, ['branch', 'release'])

      yield* git(project, ['push', '--quiet', 'origin', 'release'])

      yield* fs.writeFileString(
        transport,
        `#!/bin/sh\ngit -C '${project}' update-ref -d refs/heads/release\nexec git upload-pack '${origin}'\n`,
        { mode: 0o755 },
      )

      yield* git(project, ['config', 'protocol.ext.allow', 'always'])

      yield* git(project, ['remote', 'set-url', 'origin', `ext::${transport}`])

      const refused = yield* creation
        .create({
          ...request,
          inputId: InputId.make('deleted-base'),
          checkout: { _tag: 'NewWorktree', base: 'release', fromRemote: true },
        })
        .pipe(Effect.flip)

      expect(refused).toMatchObject({ reason: 'InvalidSettings' })
      expect(yield* localBranches(project)).toEqual(['main'])
    }),
  )
})

test('fetches the upstream of a local branch that is named like a tracking ref', async () => {
  await run(
    Effect.gen(function* () {
      const { project, commitFile, creation, request, threads } = yield* scenario
      const base = 'refs/remotes/origin/main'

      yield* git(project, ['branch', 'release'])

      const release = yield* commitFile('release', 'release.txt', 'from release')

      yield* git(project, ['push', '--quiet', 'origin', 'main', 'release'])

      yield* git(project, ['update-ref', `refs/heads/${base}`, 'refs/heads/main'])

      yield* git(project, ['config', `branch.${base}.remote`, 'origin'])

      yield* git(project, ['config', `branch.${base}.merge`, 'refs/heads/release'])

      const id = yield* creation.create({
        ...request,
        inputId: InputId.make('tracking-name'),
        checkout: { _tag: 'NewWorktree', base, fromRemote: true },
      })

      const { cwd } = Option.getOrThrow(yield* threads.find(id))

      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(release)
    }),
  )
})

test('starts from the upstream of the base, and offers no source when the remote is ambiguous', async () => {
  await run(
    Effect.gen(function* () {
      const { project, commitFile, creation, request, threads } = yield* scenario
      const fork = join(dirname(project), 'fork.git')

      yield* git(project, ['init', '--quiet', '--bare', fork])

      yield* git(project, ['remote', 'add', 'fork', fork])

      yield* git(project, ['branch', 'release'])

      yield* git(project, ['branch', 'untracked'])

      const tracked = yield* commitFile('stable', 'stable.txt', 'from the fork')

      yield* git(project, ['push', '--quiet', 'fork', 'stable', 'main:release'])

      yield* git(project, ['push', '--quiet', 'origin', 'main:stable', 'main:release'])

      yield* git(project, ['branch', '--quiet', '--set-upstream-to=fork/stable', 'release'])

      const id = yield* creation.create({
        ...request,
        inputId: InputId.make('from-upstream'),
        checkout: { _tag: 'NewWorktree', base: 'release', fromRemote: true },
      })

      const { cwd } = Option.getOrThrow(yield* threads.find(id))

      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(tracked)

      yield* git(project, ['remote', 'rename', 'origin', 'upstream'])

      const { sources } = yield* projectBases(project)

      expect(sources.get('release')).toEqual({ remote: 'fork', branch: 'stable' })
      expect(sources.has('untracked')).toBe(false)
    }),
  )
})

test('fetches a remote base without moving a local branch, and never falls back to the cached base', async () => {
  await run(
    Effect.gen(function* () {
      const { project, commitFile, creation, request, worktrees } = yield* scenario

      yield* git(project, ['branch', 'release'])

      yield* git(project, ['push', '--quiet', 'origin', 'release'])

      const local = yield* git(project, ['rev-parse', 'release'])
      const ahead = yield* commitFile('release', 'ahead.txt', 'from origin')

      yield* git(project, ['push', '--quiet', 'origin', 'release'])

      yield* git(project, ['update-ref', 'refs/heads/release', local])

      yield* git(project, ['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*'])

      const start = (inputId: string) =>
        creation.create({
          ...request,
          inputId: InputId.make(inputId),
          checkout: { _tag: 'NewWorktree', base: 'release', fromRemote: true },
        })

      yield* start('mirrored')

      expect(yield* git(project, ['rev-parse', 'refs/heads/release'])).toBe(local)
      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/release'])).toBe(ahead)

      yield* git(project, ['remote', 'set-url', 'origin', join(dirname(project), 'offline.git')])

      const placed = yield* worktrees

      expect(yield* Effect.flip(start('offline'))).toMatchObject({ reason: 'RemoteUnavailable' })
      expect(yield* worktrees).toBe(placed)
    }),
  )
})

test('restores an archived thread detached when another worktree took its branch', async () => {
  await run(
    Effect.gen(function* () {
      const { project, start, archive } = yield* scenario

      yield* git(project, ['branch', 'shared'])

      const first = yield* start('shared', 'first')
      const saved = yield* git(first.cwd, ['rev-parse', 'HEAD'])

      yield* archivedAndCleaned(archive, first.id)

      const second = yield* start('shared', 'second')

      yield* git(second.cwd, [...commit, '--quiet', '--allow-empty', '-m', 'Moves on'])

      yield* archive.unarchive(first.id)

      expect(second.cwd).not.toBe(first.cwd)
      expect(yield* git(first.cwd, ['rev-parse', 'HEAD'])).toBe(saved)
      expect(yield* git(first.cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD')
      expect(yield* git(second.cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/shared')

      yield* git(first.cwd, [...commit, '--quiet', '--allow-empty', '-m', 'Only here'])

      expect(yield* archivedAndCleaned(archive, first.id)).toMatchObject({
        _tag: 'Kept',
        reason: 'UnreachableCommits',
      })
    }),
  )
})

test('checks out a local branch without owning it, and archive keeps it for unarchive', async () => {
  await run(
    Effect.gen(function* () {
      const { project, root, commitFile, start, worktrees, archive, threads, fs, provider } =
        yield* scenario

      const local = yield* commitFile('feature/login', 'login.txt', 'local')

      yield* git(project, ['push', '--quiet', 'origin', 'feature/login'])

      const ahead = yield* commitFile('feature/login', 'ahead.txt', 'ahead')

      yield* git(project, ['push', '--quiet', 'origin', 'feature/login'])

      yield* git(project, ['update-ref', 'refs/heads/feature/login', local])

      const thread = yield* start('feature/login')
      const path = join(root, 'feature-login')

      expect(ahead).not.toBe(local)
      expect(thread).toMatchObject({ cwd: path, project })
      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/feature/login')
      expect(yield* git(path, ['rev-parse', 'HEAD'])).toBe(local)
      expect(yield* threads.branches.find(path)).toEqual(Option.none())
      expect(yield* worktrees).not.toContain('locked')

      expect(JSON.stringify(provider.requests)).toContain(
        'Reuse this worktree and its selected branch.',
      )

      expect(yield* archivedAndCleaned(archive, thread.id)).toMatchObject({ _tag: 'Removed' })
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* git(project, ['rev-parse', 'refs/heads/feature/login'])).toBe(local)

      yield* archive.unarchive(thread.id)

      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/feature/login')
    }),
  )
})

test('fetches a branch that only the remote has and tracks it', async () => {
  await run(
    Effect.gen(function* () {
      const { project, publishOnly, start, fs, threads } = yield* scenario

      yield* git(project, ['push', '--quiet', 'origin', 'main'])

      const head = yield* publishOnly('fix/remote', 'remote.txt', 'from origin')

      expect(yield* branchExists(project, 'fix/remote')).toBe(false)

      const { cwd } = yield* start('fix/remote')

      expect(basename(cwd)).toBe('fix-remote')
      expect(yield* fs.readFileString(join(cwd, 'remote.txt'))).toBe('from origin')
      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(head)

      expect(yield* git(cwd, ['rev-parse', '--abbrev-ref', 'fix/remote@{upstream}'])).toBe(
        'origin/fix/remote',
      )

      expect(yield* threads.branches.find(cwd)).toEqual(Option.none())
    }),
  )
})

test('reuses the checkout that holds the branch unless Harness does not know it', async () => {
  await run(
    Effect.gen(function* () {
      const { project, root, start, refused, worktrees } = yield* scenario

      yield* git(project, ['branch', 'shared'])

      yield* git(project, ['branch', 'elsewhere'])

      yield* git(project, ['worktree', 'add', '--quiet', join(dirname(root), 'own'), 'elsewhere'])

      const first = yield* start('shared', 'first')
      const second = yield* start('shared', 'second')
      const main = yield* start('main')

      expect(second.cwd).toBe(first.cwd)
      expect(second.project).toBe(project)
      expect(main.cwd).toBe(project)
      expect(yield* refused('elsewhere')).toBe('BranchNameConflict')
      expect((yield* worktrees).match(/^worktree /gmu)).toHaveLength(3)
    }),
  )
})

test('takes back only the clean worktree that a stopped start of the same request left', async () => {
  await run(
    Effect.gen(function* () {
      const { project, root, start, refused, worktrees, fs } = yield* scenario
      const path = join(root, 'shared')
      const draft = join(path, 'draft.txt')

      yield* git(project, ['branch', 'shared'])

      yield* git(project, [
        'worktree',
        'add',
        '--quiet',
        '--lock',
        '--reason',
        'harness-placement-8322e87d2458',
        path,
        'shared',
      ])

      expect(yield* refused('shared', 'another')).toBe('BranchNameConflict')

      yield* fs.writeFileString(draft, 'unsaved')

      expect(yield* refused('shared', 'stopped')).toBe('BranchNameConflict')
      expect(yield* fs.readFileString(draft)).toBe('unsaved')

      yield* fs.remove(draft)

      expect((yield* start('shared', 'stopped')).cwd).toBe(path)
      expect((yield* worktrees).match(/^worktree /gmu)).toHaveLength(2)
      expect(yield* worktrees).not.toContain('locked')
    }),
  )
})

test('reports a branch the remote lacks or cannot serve and places nothing', async () => {
  await run(
    Effect.gen(function* () {
      const { project, refused, worktrees } = yield* scenario

      expect(yield* refused('absent')).toBe('InvalidSettings')

      yield* git(project, ['remote', 'set-url', 'origin', join(dirname(project), 'offline.git')])

      expect(yield* refused('unreachable')).toBe('Unavailable')

      yield* git(project, ['remote', 'remove', 'origin'])

      expect(yield* refused('no-remote')).toBe('InvalidSettings')
      expect(yield* localBranches(project)).toEqual(['main'])
      expect((yield* worktrees).match(/^worktree /gmu)).toHaveLength(1)
    }),
  )
})

test('rolls back the worktree and only a branch that the failed request created', async () => {
  await run(
    Effect.gen(function* () {
      const { project, commitFile, publishOnly, refused, worktrees } = yield* scenario

      yield* git(project, ['push', '--quiet', 'origin', 'main'])

      const local = yield* commitFile('kept', 'AGENTS.md/unreadable', 'x')

      yield* git(project, ['push', '--quiet', 'origin', 'kept'])

      yield* publishOnly('fetched', 'AGENTS.md/unreadable', 'x')

      yield* publishOnly('configured', 'AGENTS.md/unreadable', 'x')

      yield* git(project, ['config', 'branch.configured.remote', 'fork'])

      yield* git(project, ['config', 'branch.configured.merge', 'refs/heads/earlier'])

      expect(yield* refused('kept')).toBe('InvalidSettings')
      expect(yield* refused('fetched')).toBe('InvalidSettings')
      expect(yield* refused('configured')).toBe('InvalidSettings')
      expect(yield* branchExists(project, 'configured')).toBe(false)
      expect(yield* git(project, ['config', 'branch.configured.remote'])).toBe('fork')
      expect(yield* git(project, ['config', 'branch.configured.merge'])).toBe('refs/heads/earlier')
      expect((yield* worktrees).match(/^worktree /gmu)).toHaveLength(1)
      expect(yield* git(project, ['rev-parse', 'refs/heads/kept'])).toBe(local)
      expect(yield* branchExists(project, 'fetched')).toBe(false)
      expect(yield* git(project, ['config', '--list'])).not.toContain('branch.fetched.')
    }),
  )
})

test('opens a branch from the remote of its repository and never from another one', async () => {
  await run(
    Effect.gen(function* () {
      const scoped = yield* scenario
      const { project, commitFile, start, refused, worktrees, addSshRemote, fs } = scoped
      const repository = { owner: 'Contributor', name: 'Atlas' }
      const fork = yield* addSshRemote('fork', 'contributor/atlas')

      yield* commitFile('layer', 'upstream.txt', 'from origin')

      yield* git(project, ['push', '--quiet', 'origin', 'layer'])

      yield* git(project, ['branch', '--quiet', '-D', 'layer'])

      const head = yield* commitFile('layer', 'fork.txt', 'from the fork')

      yield* git(project, ['push', '--quiet', fork, 'layer'])

      yield* git(project, ['branch', '--quiet', '-D', 'layer'])

      expect(yield* refused('layer', 'unknown', { owner: 'gone', name: 'atlas' })).toBe(
        'RemoteMissing',
      )

      expect(yield* branchExists(project, 'layer')).toBe(false)

      yield* git(project, ['fetch', '--quiet', 'fork'])

      const sources = yield* scoped.sources

      const scope = {
        _tag: 'NewChat',
        project,
        checkout: { _tag: 'BranchWorktree', branch: 'layer', repository },
      } as const

      expect(yield* sources.searchFiles({ scope, query: 'txt' })).toEqual(['fork.txt'])

      const { cwd } = yield* start('layer', 'from-fork', repository)

      expect(yield* fs.readFileString(join(cwd, 'fork.txt'))).toBe('from the fork')
      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(head)

      expect(yield* git(cwd, ['rev-parse', '--abbrev-ref', 'layer@{upstream}'])).toBe('fork/layer')

      expect((yield* start('layer', 'again', repository)).cwd).toBe(cwd)

      expect(yield* refused('layer', 'other', { owner: 'other', name: 'atlas' })).toBe(
        'BranchNameConflict',
      )

      expect((yield* worktrees).match(/^worktree /gmu)).toHaveLength(2)
    }),
  )
})

test('offers files and skills from the remote branch before it is checked out', async () => {
  await run(
    Effect.gen(function* () {
      const scoped = yield* scenario
      const { project, publishOnly, fs } = scoped

      const writeSkill = Effect.fnUntraced(function* (root: string, name: string) {
        const directory = join(root, '.agents', 'skills', name)

        yield* fs.makeDirectory(directory, { recursive: true })

        yield* fs.writeFileString(
          join(directory, 'SKILL.md'),
          `---\nname: ${name}\ndescription: Local\n---\n`,
        )
      })

      yield* git(project, ['push', '--quiet', 'origin', 'main'])

      yield* publishOnly(
        'remote-skill',
        '.agents/skills/release/SKILL.md',
        '---\nname: release\ndescription: Ship it\n---\n',
      )

      yield* writeSkill(project, 'current-only')

      yield* writeSkill(dirname(project), 'mine')

      const sources = yield* scoped.sources

      const scope = {
        _tag: 'NewChat',
        project,
        checkout: { _tag: 'BranchWorktree', branch: 'remote-skill' },
      } as const

      const mine = { name: 'mine', description: 'Local', source: 'Personal' } as const

      expect(yield* sources.listSkills({ scope })).toEqual([mine])
      expect(yield* sources.searchFiles({ scope, query: 'SKILL' })).toEqual([])

      yield* git(project, ['fetch', '--quiet', 'origin'])

      expect(yield* sources.listSkills({ scope })).toEqual([
        { name: 'release', description: 'Ship it', source: 'Project' },
        mine,
      ])

      expect(yield* sources.searchFiles({ scope, query: 'SKILL' })).toEqual([
        '.agents/skills/release/SKILL.md',
      ])
    }),
  )
})

const accepted = (branch: string) => Schema.is(Checkout)({ _tag: 'BranchWorktree', branch })

test('lists the skills of the cached remote base without fetching', async () => {
  await run(
    Effect.gen(function* () {
      const scoped = yield* scenario
      const { project, commitFile } = scoped

      const commitSkill = (name: string) =>
        commitFile(
          'release',
          '.agents/skills/ship/SKILL.md',
          `---\nname: ${name}\ndescription: Ship it\n---\n`,
        )

      const local = yield* commitSkill('local')
      const cached = yield* commitSkill('cached')

      yield* commitSkill('live')

      yield* git(project, ['push', '--quiet', 'origin', 'release'])

      yield* git(project, ['update-ref', 'refs/heads/release', local])

      yield* git(project, ['update-ref', 'refs/remotes/origin/release', cached])

      const { listSkills } = yield* scoped.sources

      const checkout = { _tag: 'NewWorktree', base: 'release', fromRemote: true } as const

      expect(yield* listSkills({ scope: { _tag: 'NewChat', project, checkout } })).toEqual([
        { name: 'cached', description: 'Ship it', source: 'Project' },
      ])

      expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/release'])).toBe(cached)
    }),
  )
})

test('accepts only branch names that are safe to pass to Git', () => {
  expect(['main', 'feat/Login-2', 'release/v1.2'].filter(accepted)).toEqual([
    'main',
    'feat/Login-2',
    'release/v1.2',
  ])

  expect(
    [
      '',
      '-d',
      '--upload-pack=sh',
      'a:b',
      'a b',
      'a*',
      'a..b',
      'a@{1}',
      'a^',
      'a~1',
      'HEAD',
      '@',
      '/a',
      'a/',
      'a.lock',
      'a\nb',
    ].filter(accepted),
  ).toEqual([])
})

test('refuses to switch the project branch over an edit that a stale file monitor does not report', async () => {
  await run(
    Effect.gen(function* () {
      const { project, commitFile, creation, request, fs } = yield* scenario
      const notes = join(project, 'notes.txt')

      yield* commitFile('main', 'notes.txt', 'saved')

      yield* commitFile('release', 'notes.txt', 'release')

      yield* breakFileMonitor(project, project)

      yield* fs.writeFileString(notes, 'only copy of this edit')

      expect(yield* git(project, ['status', '--porcelain'])).toBe('')

      const refused = yield* Effect.exit(
        creation.create({
          ...request,
          inputId: InputId.make('stale-monitor'),
          checkout: { _tag: 'Branch', branch: 'release' },
        }),
      )

      expect(yield* fs.readFileString(notes)).toBe('only copy of this edit')
      expect(refused).toMatchObject(Exit.fail({ reason: 'UncommittedChanges' }))
    }),
  )
})
