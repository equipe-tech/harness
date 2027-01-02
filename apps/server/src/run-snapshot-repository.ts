import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import {
  configEnabled,
  snapshotGit,
  SnapshotGitFailure,
  snapshotGitText,
  SnapshotUnsupported,
} from './run-snapshot-git.ts'

const configKeys = String.raw`^(core\.(sparsecheckout|autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode|checkstat|trustctime|ignorestat|attributesfile|checkroundtripencoding)|filter\..*)$`

const withoutRepository = /not a git repository|must be run in a work tree/u

const isIgnored = (cwd: string, prefix: string) =>
  prefix === ''
    ? Effect.succeed(false)
    : snapshotGit(cwd, ['check-ignore', '--no-index', '-z', '--stdin'], {
        input: `./../${prefix.slice(0, -1).split('/').at(-1)}\0`,
        allowFailure: true,
      }).pipe(Effect.map(({ code }) => code === 0))

const supportsSparse = (cwd: string) =>
  snapshotGit(cwd, ['add', '-h'], { allowFailure: true }).pipe(
    Effect.map(({ stdout, output }) => /--(?:\[no-\])?sparse\b/u.test(stdout + output)),
  )

const locatedPaths = (listed: string, code: number) => {
  const lines = listed.split('\n')
  const [common = '', index = '', root = '', prefix = '', head = ''] = lines

  return code > 1 || lines.length !== (code === 0 ? 6 : 5)
    ? undefined
    : { common, index, root, prefix, head: code === 0 ? head : undefined }
}

const locateRepository = Effect.fnUntraced(function* (cwd: string) {
  const args = [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
    '--git-path',
    'index',
    '--show-toplevel',
    '--show-prefix',
    '--verify',
    '--quiet',
    'HEAD',
  ]

  const { code, stdout, output } = yield* snapshotGit(cwd, args, { allowFailure: true })

  if (withoutRepository.test(output)) {
    return yield* new SnapshotUnsupported({ message: 'The folder is not in a Git repository.' })
  }

  const located = locatedPaths(stdout, code)

  return located ?? (yield* new SnapshotGitFailure({ args, code, output }))
})

export const snapshotRepository = Effect.fnUntraced(function* (cwd: string) {
  const located = yield* locateRepository(cwd)

  const { config, ignored } = yield* Effect.all(
    {
      config: snapshotGit(cwd, ['config', '--null', '--get-regexp', configKeys], {
        allowFailure: true,
      }).pipe(Effect.map(({ stdout: values }) => values)),
      ignored: isIgnored(cwd, located.prefix),
    },
    { concurrency: 2 },
  )

  const sparse = configEnabled(config, 'core.sparsecheckout') && (yield* supportsSparse(cwd))

  return { ...located, cwd, config, ignored, sparse }
})

export type SnapshotRepository = Effect.Success<ReturnType<typeof snapshotRepository>>

export const populatedSubmodules = Effect.fnUntraced(function* ({ cwd, root }: SnapshotRepository) {
  const fs = yield* FileSystem.FileSystem

  if (!(yield* fs.exists(join(root, '.gitmodules')))) {
    return []
  }

  const listed = yield* snapshotGitText(cwd, [
    'submodule',
    'foreach',
    '--quiet',
    String.raw`printf "%s\0" "$displaypath"`,
  ])

  return listed.split('\0').filter((path) => path !== '' && !path.startsWith('../'))
})
