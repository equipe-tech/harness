import { dirname, isAbsolute, join } from 'node:path'

import { Data, Effect, FileSystem, Stream } from 'effect'

class GitFailure extends Data.TaggedError('GitFailure')<{
  readonly args: ReadonlyArray<string>
  readonly output: string
}> {}

class BranchNameConflict extends Data.TaggedError('BranchNameConflict') {}

const gitProcess = (cwd: string) =>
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

export const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn(['git', ...args], { ...gitProcess(cwd), stderr: 'pipe' })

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
    '--format=%(refname:lstrip=2)',
    'refs/heads',
  ]).pipe(Effect.map((output) => output.split('\n').filter(Boolean)))

export const branchFiles = (directory: string, branch: string) =>
  git(directory, ['ls-tree', '-r', '-z', '--name-only', `refs/heads/${branch}`]).pipe(
    Effect.map((output) => output.split('\0').filter(Boolean)),
  )

export const branchExists = (directory: string, branch: string) =>
  git(directory, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

const slugPart = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/u, '')

export const worktreeSlug = (text: string, inputId: string) =>
  slugPart(text.trimStart().split('\n', 1)[0] ?? '') ||
  `thread-${new Bun.CryptoHasher('sha256').update(inputId).digest('hex').slice(0, 12)}`

export const cleanCheckout = (directory: string) =>
  git(directory, ['status', '--porcelain', '--untracked-files=no']).pipe(
    Effect.map((output) => output.length === 0),
  )

export const switchBranch = (directory: string, branch: string) =>
  git(directory, ['switch', '--no-guess', branch]).pipe(Effect.asVoid)

type WorktreeNaming = {
  readonly name?: string
  readonly semanticName: string | null
  readonly messageSlug: string
  readonly branches: ReadonlyArray<string>
}

const worktreeNames = ({ name, semanticName, messageSlug, branches }: WorktreeNaming) => {
  const namespaceTaken = (branch: string) => branches.some((ref) => branch.startsWith(`${ref}/`))

  const refTaken = (branch: string) =>
    branches.some((ref) => ref === branch || ref.startsWith(`${branch}/`))

  const semantic = semanticName !== null && !namespaceTaken(semanticName) ? semanticName : null
  const preferred = name ?? semantic
  const requested = preferred ?? `harness/${messageSlug}`
  const slug = slugPart(preferred ?? '') || messageSlug

  if (namespaceTaken(requested) || (name !== undefined && refTaken(name))) {
    return Effect.fail(new BranchNameConflict())
  }

  return Effect.succeed((suffix: string) => {
    const branch = name ?? `${requested}${suffix}`

    return refTaken(branch) ? null : { branch, directory: `${slug}${suffix}` }
  })
}

export const addWorktree = (
  options: WorktreeNaming & {
    readonly project: string
    readonly base: string
    readonly root: string
    readonly reserved: (path: string) => Effect.Effect<boolean>
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const candidate = yield* worktreeNames(options)

    for (let attempt = 1; attempt <= 50; attempt++) {
      const names = candidate(attempt === 1 ? '' : `-${attempt}`)

      if (names === null) {
        continue
      }

      const { branch, directory } = names
      const path = join(options.root, directory)

      if ((yield* fs.exists(path)) || (yield* options.reserved(path))) {
        continue
      }

      yield* fs.makeDirectory(options.root, { recursive: true })

      yield* git(options.project, [
        'worktree',
        'add',
        '-b',
        branch,
        path,
        `refs/heads/${options.base}`,
      ])

      return { path, branch }
    }

    return yield* Effect.fail(
      new GitFailure({ args: ['worktree', 'add'], output: 'No free worktree name' }),
    )
  })

type WorktreeLoss = 'UncommittedChanges' | 'UnreachableCommits'

export type WorktreeInspection =
  | {
      readonly _tag: 'Inspected'
      readonly branch: string | null
      readonly head: string
      readonly losses: ReadonlyArray<WorktreeLoss>
    }
  | { readonly _tag: 'Unavailable' }

const linkedWorktrees = (project: string) =>
  git(project, ['worktree', 'list', '--porcelain']).pipe(
    Effect.map((output) =>
      output
        .split('\n')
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

    const status = yield* git(path, ['status', '--porcelain', '--untracked-files=all'])
    const branch = yield* currentBranch(path)
    const head = yield* git(path, ['rev-parse', '--verify', 'HEAD'])
    const lost = branch === null && (yield* unreachable(project, head))

    const losses = [
      ...(status.length > 0 ? ['UncommittedChanges' as const] : []),
      ...(lost ? ['UnreachableCommits' as const] : []),
    ]

    return { _tag: 'Inspected', branch, head, losses } as const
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
