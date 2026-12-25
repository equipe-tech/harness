import { dirname, join } from 'node:path'

import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Effect, FileSystem } from 'effect'

import { gitProcess } from './git-checkout.ts'
import { requirePrivateDirectory } from './private-file.ts'
import { digest, requireMatch, UnverifiedBackup } from './worktree-backup-files.ts'

const snapshotGit = (cwd: string, environment: Readonly<Record<string, string>>) => {
  const inherited = Object.entries(gitProcess(cwd).env).filter(([key]) => !key.startsWith('GIT_'))

  const env = {
    ...Object.fromEntries(inherited),
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...environment,
  }

  return (...args: ReadonlyArray<string>) =>
    Effect.tryPromise({
      try: async () => {
        const child = spawnGit(
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'core.fsmonitor=false',
            '-c',
            'core.splitIndex=false',
            ...args,
          ],
          { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' },
        )

        const [code, output] = await Promise.all([child.exited, child.stdout.text()])

        if (code !== 0) {
          throw new UnverifiedBackup()
        }

        return output
      },
      catch: () => new UnverifiedBackup(),
    }).pipe(Effect.map((output) => (output.endsWith('\n') ? output.slice(0, -1) : output)))
}

const repositoryGit = (directory: string) =>
  snapshotGit(directory, {
    GIT_DIR: directory,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  })

const copyBase = (source: string, destination: string, head: string) =>
  repositoryGit(destination)(
    'fetch',
    '--no-tags',
    '--no-prune',
    '--no-prune-tags',
    '--no-write-fetch-head',
    '--no-auto-maintenance',
    '--no-recurse-submodules',
    '--refmap=',
    source,
    head,
  )

export const backupRepository = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  checkout: string,
  path: string,
  head?: string,
) {
  const common = yield* snapshotGit(checkout, {})(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  )

  const root = yield* fs.realPath(dirname(path))
  const directory = join(dirname(root), '.harness-snapshots-' + digest(common) + '.git')
  const objects = join(directory, 'objects')

  if (head) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
  }

  const privateStore = Effect.gen(function* () {
    yield* requireMatch((yield* fs.realPath(directory)) === directory)

    yield* requirePrivateDirectory(directory).pipe(Effect.provideService(FileSystem.FileSystem, fs))
  })

  yield* privateStore

  yield* requireMatch((yield* fs.stat(root)).dev === (yield* fs.stat(directory)).dev)

  const run = repositoryGit(directory)

  if (head && !(yield* fs.exists(join(directory, 'HEAD')))) {
    const format = head.length === 40 ? 'sha1' : 'sha256'

    yield* run('init', '--bare', '--template=', '--object-format=' + format)
  }

  const identity = yield* run(
    'rev-parse',
    '--is-bare-repository',
    '--path-format=absolute',
    '--git-common-dir',
  )

  yield* requireMatch(identity === 'true\n' + directory)

  yield* requireMatch((yield* fs.realPath(objects)) === objects)

  if (head) {
    yield* copyBase(common, directory, head)
  }

  const index = Effect.gen(function* () {
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-index-' })

    return snapshotGit(checkout, {
      GIT_INDEX_FILE: join(temporary, 'index'),
      GIT_OBJECT_DIRECTORY: objects,
    })
  })

  return {
    run,
    index,
    directory,
    privateStore,
    restoreBase: (base: string) =>
      repositoryGit(common)('cat-file', '-e', base).pipe(
        Effect.catch(() => copyBase(directory, common, base)),
      ),
  }
})
