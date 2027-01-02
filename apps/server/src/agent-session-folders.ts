import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import { Effect, FileSystem, Option, Stream } from 'effect'

import { gitOutput, readCheckout } from './git-checkout.ts'
import { expandPath } from './home-paths.ts'

const gitTimeout = '2 seconds'

export type SessionFolder = {
  readonly key: string
  readonly path: string
  readonly cwd: string
  readonly branch: string | null
}

const real = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(path)).pipe(
    Effect.orElseSucceed(() => path),
  )

const folderKey = (path: string) =>
  Effect.tryPromise(() => Bun.file(path).stat()).pipe(
    Effect.map((info) =>
      info.isDirectory() ? Option.some(`${info.dev}:${info.ino}`) : Option.none(),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  )

const gitText = (cwd: string, args: ReadonlyArray<string>) =>
  gitOutput(cwd, args).pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.timeout(gitTimeout),
    Effect.map((output) => output.trim()),
    Effect.orElseSucceed(() => ''),
  )

const inside = (folder: string, path: string) => path === folder || path.startsWith(`${folder}/`)

const mainCheckout = Effect.fnUntraced(function* (folder: string) {
  const output = yield* gitText(folder, [
    'rev-parse',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir',
  ])

  const [gitDirectory, common] = output.split('\n')

  if (gitDirectory === undefined || common === undefined) {
    return undefined
  }

  if (gitDirectory === common) {
    return folder
  }

  const bare = yield* gitText(folder, ['--git-dir', common, 'rev-parse', '--is-bare-repository'])

  if (bare === 'true') {
    return folder
  }

  return bare === 'false' && basename(common) === '.git' ? dirname(common) : undefined
})

export const makeSessionFolders = Effect.fnUntraced(function* (
  home: string,
  projects: ReadonlyArray<string>,
) {
  const realHome = yield* real(home)
  const realProjects = yield* Effect.forEach(projects, real)
  const added = new Set([...projects, ...realProjects])
  const homes = [home, realHome]

  const scratch = new Set([
    ...homes,
    resolve(tmpdir()),
    yield* real(tmpdir()),
    '/tmp',
    '/private/tmp',
  ])

  const scratchParents = homes.flatMap((root) => [
    join(root, 'Downloads'),
    join(root, 'Documents', 'Codex'),
  ])

  const owned = homes.map((root) => join(root, '.harness'))

  const isOwned = (path: string) =>
    owned.some((root) => inside(root, path)) ||
    /\/\.harness\/(?:worktrees|task-worktrees)\//u.test(`${path}/`)

  const isScratch = (path: string) =>
    scratch.has(path) || scratchParents.some((root) => inside(root, path))

  const isExcluded = (path: string) => isOwned(path) || (isScratch(path) && !added.has(path))

  const offered = Effect.fnUntraced(function* (path: string) {
    if (isExcluded(path) || isExcluded(yield* real(path))) {
      return Option.none<string>()
    }

    return yield* folderKey(path)
  })

  const keys = yield* Effect.forEach(projects, (path) =>
    Effect.map(folderKey(path), (key) => ({ path, key: Option.getOrUndefined(key) })),
  )

  const projectPath = (key: string, path: string) =>
    keys.find((project) => project.key === key)?.path ?? path

  const locate = Effect.fnUntraced(function* (recorded: string) {
    const cwd = expandPath(recorded, home)

    if (!isAbsolute(recorded) && !recorded.startsWith('~')) {
      return Option.none<SessionFolder>()
    }

    if (Option.isNone(yield* offered(cwd))) {
      return Option.none<SessionFolder>()
    }

    const pointer = yield* Effect.tryPromise(() => Bun.file(join(cwd, '.git')).stat()).pipe(
      Effect.map((info) => info.isFile()),
      Effect.orElseSucceed(() => false),
    )

    const main = pointer ? yield* mainCheckout(cwd) : cwd
    const key = main === undefined ? Option.none<string>() : yield* offered(main)

    if (main === undefined || Option.isNone(key)) {
      return Option.none<SessionFolder>()
    }

    const path = projectPath(key.value, yield* real(main))

    if (main === cwd) {
      return Option.some<SessionFolder>({ key: key.value, path, cwd: path, branch: null })
    }

    const { branch } = yield* readCheckout(cwd)

    return Option.some<SessionFolder>({
      key: key.value,
      path,
      cwd: yield* real(cwd),
      branch: branch === '.invalid' ? null : branch,
    })
  })

  const isMovable = Effect.fnUntraced(function* (recorded: string) {
    const path = expandPath(recorded, home)

    return isScratch(path) && !isOwned(path) && !isOwned(yield* real(path))
  })

  return { locate, isMovable }
})
