import { dirname, isAbsolute, join } from 'node:path'

import { Data, Effect, FileSystem, Stream } from 'effect'

import { makeBranchFilesCache } from './branch-files-cache.ts'

export class GitFailure extends Data.TaggedError('GitFailure')<{
  readonly args: ReadonlyArray<string>
  readonly output: string
}> {}

export const gitProcess = (cwd: string) =>
  ({
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }) as const

export const gitOutput = (cwd: string, args: ReadonlyArray<string>) =>
  Stream.unwrap(
    Effect.acquireRelease(
      Effect.try({
        try: () => Bun.spawn(['git', ...args], { ...gitProcess(cwd), stderr: 'ignore' }),
        catch: (cause) => new GitFailure({ args, output: String(cause) }),
      }),
      (child) => Effect.sync(() => child.kill()),
    ).pipe(
      Effect.map((child) =>
        Stream.fromReadableStream({
          evaluate: () => child.stdout,
          onError: (cause) => new GitFailure({ args, output: String(cause) }),
        }),
      ),
    ),
  )

export const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  input?: string,
  env?: Record<string, string>,
) =>
  Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn(['git', ...args], {
        ...gitProcess(cwd),
        env: { ...gitProcess(cwd).env, ...env },
        stdin: input === undefined ? 'ignore' : Buffer.from(input),
        stderr: 'pipe',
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
        ? Effect.succeed(stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout)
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
    '--format=%(refname:lstrip=2)',
    'refs/heads',
  ]).pipe(Effect.map((output) => output.split('\n').filter(Boolean)))

export const createBranch = (project: string, ref: string, head: string, token: string) =>
  git(project, ['update-ref', '--no-deref', '--create-reflog', '-m', token, ref, head, ''])

export const hasOtherRef = (project: string, ref: string, head: string) =>
  Effect.gen(function* () {
    const holders = yield* git(project, [
      'for-each-ref',
      '--contains',
      head,
      '--format=%(refname)%00%(symref)',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ])

    return holders.split('\n').some((holder) => holder.endsWith('\0') && holder !== `${ref}\0`)
  })

const branchFilesCache = makeBranchFilesCache(16 * 1024 * 1024)
const listTree = ['ls-tree', '-r', '-z', '--name-only']

export const branchFiles = (directory: string, branch: string) =>
  Effect.gen(function* () {
    const ref = `refs/heads/${branch}^{tree}`

    const revisions = yield* git(directory, [
      'rev-parse',
      '--glob=refs/replace/*',
      '--verify',
      '--quiet',
      ref,
    ])

    const hasReplacements =
      revisions.includes('\n') || process.env.GIT_REPLACE_REF_BASE !== undefined

    const key = hasReplacements ? undefined : `${directory}\0${revisions}`
    const cached = key === undefined ? undefined : branchFilesCache.get(key)

    if (cached !== undefined) {
      return cached
    }

    const output = yield* git(
      directory,
      hasReplacements ? [...listTree, ref] : ['--no-replace-objects', ...listTree, revisions],
    )

    const files = output.split('\0').filter(Boolean)

    if (key !== undefined) {
      branchFilesCache.set(key, files)
    }

    return files
  })

export const branchExists = (directory: string, branch: string) =>
  git(directory, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

export const slugPart = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/u, '')

const inputHash = (inputId: string) =>
  new Bun.CryptoHasher('sha256').update(inputId).digest('hex').slice(0, 12)

export const provisionalBranch = (inputId: string) => `harness/${inputHash(inputId)}`

export const cleanCheckout = (directory: string) =>
  git(directory, ['status', '--porcelain', '--untracked-files=no']).pipe(
    Effect.map((output) => output.length === 0),
  )

export const switchBranch = (directory: string, branch: string) =>
  git(directory, ['switch', '--no-guess', branch]).pipe(Effect.asVoid)

type WorktreeLoss = 'UncommittedChanges' | 'UnreachableCommits'

export type WorktreeInspection =
  | {
      readonly _tag: 'Inspected'
      readonly branch: string | null
      readonly head: string
      readonly status: string
      readonly index: string
      readonly losses: ReadonlyArray<WorktreeLoss>
    }
  | { readonly _tag: 'Unavailable' }

const linkedWorktrees = (project: string) =>
  git(project, ['worktree', 'list', '--porcelain', '-z']).pipe(
    Effect.map((output) =>
      output
        .split('\0')
        .flatMap((line) => (line.startsWith('worktree ') ? [line.slice('worktree '.length)] : []))
        .slice(1),
    ),
  )

export const isLinkedWorktree = (project: string, path: string) =>
  linkedWorktrees(project).pipe(
    Effect.map((linked) => linked.includes(path)),
    Effect.orElseSucceed(() => false),
  )

const currentBranch = (directory: string) =>
  git(directory, ['symbolic-ref', '--quiet', 'HEAD']).pipe(
    Effect.map((ref) => (ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null)),
    Effect.orElseSucceed(() => null),
  )

const unreachable = (project: string, head: string) =>
  git(project, [
    'for-each-ref',
    '--contains',
    head,
    '--count=1',
    '--format=%(refname)',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
  ]).pipe(Effect.map((holders) => holders.length === 0))

export const inspectWorktree = (project: string, path: string) =>
  Effect.gen(function* () {
    if (!(yield* isLinkedWorktree(project, path))) {
      return { _tag: 'Unavailable' } as const
    }

    const entries = yield* git(path, ['ls-files', '--stage', '-v', '-z'])

    if (entries.includes('�') || /(?:^|\0)(?:[a-zS] |. 160000 )/u.test(entries)) {
      return { _tag: 'Unavailable' } as const
    }

    const index = new Bun.CryptoHasher('sha256').update(entries).digest('hex')

    const status = yield* git(path, [
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ])

    const branch = yield* currentBranch(path)
    const head = yield* git(path, ['rev-parse', '--verify', 'HEAD'])
    const lost = branch === null && (yield* unreachable(project, head))

    const losses = [
      ...(status.length > 0 ? ['UncommittedChanges' as const] : []),
      ...(lost ? ['UnreachableCommits' as const] : []),
    ]

    return { _tag: 'Inspected', branch, head, index, status, losses } as const
  }).pipe(Effect.orElseSucceed((): WorktreeInspection => ({ _tag: 'Unavailable' })))

export const removeWorktree = (project: string, path: string, force: boolean) =>
  git(project, ['worktree', 'remove', ...(force ? ['--force'] : []), path]).pipe(Effect.asVoid)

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
