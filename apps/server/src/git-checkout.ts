import { dirname, isAbsolute, join } from 'node:path'

import { Data, Effect, FileSystem } from 'effect'

export class GitFailure extends Data.TaggedError('GitFailure')<{
  readonly args: ReadonlyArray<string>
  readonly output: string
}> {}

export const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn(['git', ...args], {
        cwd,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })

      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ])

      return { code, stdout, stderr }
    },
    catch: (cause) => new GitFailure({ args, output: String(cause) }),
  }).pipe(
    Effect.flatMap(({ code, stdout, stderr }) =>
      code === 0
        ? Effect.succeed(stdout.trimEnd())
        : Effect.fail(new GitFailure({ args, output: stderr.trim() })),
    ),
  )

const headDirectory = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dotGit = join(directory, '.git')
    const info = yield* fs.stat(dotGit)

    if (info.type === 'Directory') {
      return dotGit
    }

    const pointer = yield* fs.readFileString(dotGit)
    const target = /^gitdir: (.+)$/mu.exec(pointer)?.[1]?.trim()

    if (target === undefined) {
      return yield* Effect.fail(new GitFailure({ args: [], output: 'Missing gitdir' }))
    }

    return isAbsolute(target) ? target : join(dirname(dotGit), target)
  })

export const readCheckout = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const head = yield* fs.readFileString(join(yield* headDirectory(directory), 'HEAD'))
    const branch = /^ref: refs\/heads\/(.+)$/mu.exec(head)?.[1]?.trim() ?? null

    return { git: true, branch }
  }).pipe(Effect.orElseSucceed(() => ({ git: false, branch: null })))

export const localBranches = (directory: string) =>
  git(directory, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname:short)',
    'refs/heads',
  ]).pipe(Effect.map((output) => output.split('\n').filter(Boolean)))

export const branchExists = (directory: string, branch: string) =>
  git(directory, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

export const worktreeSlug = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/u, '') || 'thread'

export const cleanCheckout = (directory: string) =>
  git(directory, ['status', '--porcelain', '--untracked-files=no']).pipe(
    Effect.map((output) => output.length === 0),
  )

export const switchBranch = (directory: string, branch: string) =>
  git(directory, ['switch', '--no-guess', branch]).pipe(Effect.asVoid)

export const addWorktree = (options: {
  readonly project: string
  readonly base: string
  readonly root: string
  readonly slug: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    for (let attempt = 1; attempt <= 50; attempt++) {
      const name = attempt === 1 ? options.slug : `${options.slug}-${attempt}`
      const branch = `harness/${name}`
      const path = join(options.root, name)

      if ((yield* branchExists(options.project, branch)) || (yield* fs.exists(path))) {
        continue
      }

      yield* fs.makeDirectory(options.root, { recursive: true })

      yield* git(options.project, ['worktree', 'add', '-b', branch, path, options.base])

      return { path, branch }
    }

    return yield* Effect.fail(
      new GitFailure({ args: ['worktree', 'add'], output: 'No free worktree name' }),
    )
  })

export type WorktreeHold = 'UncommittedChanges' | 'UnreachableCommits' | 'Unavailable'

export type WorktreeInspection =
  | { readonly _tag: 'Removable'; readonly branch: string | null; readonly head: string }
  | { readonly _tag: 'Held'; readonly reason: WorktreeHold }

const linkedWorktrees = (project: string) =>
  git(project, ['worktree', 'list', '--porcelain']).pipe(
    Effect.map((output) =>
      output
        .split('\n')
        .flatMap((line) => (line.startsWith('worktree ') ? [line.slice('worktree '.length)] : []))
        .slice(1),
    ),
  )

const currentBranch = (directory: string) =>
  git(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD']).pipe(
    Effect.map((branch): string | null => branch || null),
    Effect.orElseSucceed(() => null),
  )

export const inspectWorktree = (project: string, path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const real = yield* fs.realPath(path)

    if (!(yield* linkedWorktrees(project)).includes(real)) {
      return { _tag: 'Held', reason: 'Unavailable' } as const
    }

    if ((yield* git(real, ['status', '--porcelain'])).length > 0) {
      return { _tag: 'Held', reason: 'UncommittedChanges' } as const
    }

    const branch = yield* currentBranch(real)
    const head = yield* git(real, ['rev-parse', '--verify', 'HEAD'])

    if (branch === null) {
      const holders = yield* git(project, [
        'for-each-ref',
        '--contains',
        head,
        '--count=1',
        '--format=%(refname)',
        'refs/heads',
        'refs/remotes',
        'refs/tags',
      ])

      if (holders.length === 0) {
        return { _tag: 'Held', reason: 'UnreachableCommits' } as const
      }
    }

    return { _tag: 'Removable', branch, head } as const
  }).pipe(Effect.orElseSucceed((): WorktreeInspection => ({ _tag: 'Held', reason: 'Unavailable' })))

export const removeWorktree = (project: string, path: string) =>
  git(project, ['worktree', 'remove', path]).pipe(Effect.asVoid)

export const discardWorktree = (project: string, path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const real = yield* fs.realPath(path)

    if (!(yield* linkedWorktrees(project)).includes(real)) {
      return false
    }

    yield* git(project, ['worktree', 'remove', '--force', real])

    return true
  })

export const restoreWorktree = (options: {
  readonly project: string
  readonly path: string
  readonly branch: string | null
  readonly head: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* fs.makeDirectory(dirname(options.path), { recursive: true })

    const branch =
      options.branch !== null && (yield* branchExists(options.project, options.branch))
        ? options.branch
        : null

    yield* git(
      options.project,
      branch === null
        ? ['worktree', 'add', '--detach', options.path, options.head]
        : ['worktree', 'add', options.path, branch],
    )
  })
