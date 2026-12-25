import type { DiffFile, DiffFiles } from '@harness/contracts/pull-request-detail'
import { Effect } from 'effect'

import { emptyTree } from './checkout-changes.ts'
import { readGitRefs } from './checkout-refs.ts'
import { readGit, readGitOutput } from './git-read.ts'

const listedFiles = 300
const untrackedPatches = 50
const patchLimit = 400_000
const totalPatchLimit = 2_000_000

const diffArguments = [
  '-c',
  'core.quotePath=false',
  'diff',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--submodule=short',
  '--unified=3',
]

const hunksOf = (patch: string) => {
  const start = patch.indexOf('\n@@ ')

  return start === -1 ? null : patch.slice(start + 1).replace(/\n$/u, '')
}

const countsOf = (hunks: string | null) => {
  let additions = 0
  let deletions = 0

  for (const line of hunks?.split('\n') ?? []) {
    additions += Number(line.startsWith('+'))

    deletions += Number(line.startsWith('-'))
  }

  return { additions, deletions }
}

const stateOf = (status: string): DiffFile['state'] => {
  switch (status) {
    case 'A':
    case 'C':
      return 'Added'
    case 'D':
      return 'Deleted'
    case 'R':
      return 'Renamed'
    default:
      return 'Modified'
  }
}

type RawFile = { readonly status: string; readonly from: string; readonly path: string }

const rawFiles = (listed: string) => {
  const records = listed.split('\0')
  const files: Array<RawFile> = []

  for (let index = 0; index + 1 < records.length;) {
    const [record = '', from = '', to = ''] = records.slice(index, index + 3)
    const status = record.split(' ')[4]?.[0] ?? ''
    const moved = status === 'R' || status === 'C'

    files.push({ status, from, path: moved ? to : from })

    index += moved ? 3 : 2
  }

  return files
}

const escapeCharacter = (character: string) => {
  const code = character.charCodeAt(0)

  if (character === '"' || character === '\\') {
    return `\\${character}`
  }

  return code > 0x7f ? character : `\\${'abtnvfr'[code - 7] ?? code.toString(8).padStart(3, '0')}`
}

const headerPath = (path: string) => {
  const escaped = path.replaceAll(/["\\\p{Cc}]/gu, escapeCharacter)

  return escaped === path ? path : `"${escaped}"`
}

const patchesByFile = (patches: string) =>
  new Map(
    patches.split(/(?<=\n)(?=diff --git )/u).map((patch) => {
      const moved = /^(?:rename|copy) from (.*)\n(?:rename|copy) to (.*)$/mu.exec(patch)

      return [moved ? `${moved[1]}\n${moved[2]}` : patch.slice(0, patch.indexOf('\n')), patch]
    }),
  )

const patchKey = ({ status, from, path }: RawFile) =>
  status === 'R' || status === 'C'
    ? `${headerPath(from)}\n${headerPath(path)}`
    : `diff --git ${headerPath(`a/${from}`)} ${headerPath(`b/${path}`)}`

const decoded = (bytes: string) => Buffer.from(bytes, 'latin1').toString('utf8')

const parseDiff = (output: string): ReadonlyArray<DiffFile> => {
  const [listed = '', ...rest] = output.split('\0\0')
  const patches = patchesByFile(rest.join('\0\0'))

  return rawFiles(listed).flatMap((file) => {
    const { status, from, path } = file
    const section = patches.get(patchKey(file))

    if (status === 'M' && section === undefined) {
      return []
    }

    const patch = status === 'T' || section === undefined ? null : hunksOf(decoded(section))

    return [
      {
        path: decoded(path),
        ...(status === 'R' && { previousPath: decoded(from) }),
        state: stateOf(status),
        ...countsOf(patch),
        patch,
      },
    ]
  })
}

const untrackedFile = (cwd: string, path: string) =>
  readGit(cwd, [...diffArguments, '--no-index', '--', '/dev/null', path]).pipe(
    Effect.map(({ stdout }) => hunksOf(stdout)),
    Effect.orElseSucceed(() => null),
    Effect.map((patch): DiffFile => ({ path, state: 'Added', ...countsOf(patch), patch })),
  )

const withinLimits = (files: ReadonlyArray<DiffFile>) => {
  let total = 0

  return files.map((file) => {
    const size = file.patch?.length ?? 0

    if (size > patchLimit || total + size > totalPatchLimit) {
      return { ...file, patch: null }
    }

    total += size

    return file
  })
}

const baseOf = (cwd: string, remote: string | null, observedDefault: string | undefined) =>
  Effect.gen(function* () {
    const refs = yield* readGitRefs(cwd)
    const name = remote ?? 'origin'
    const branch = refs.defaults.get(name) ?? observedDefault

    const candidates =
      branch === undefined ? [] : [`refs/remotes/${name}/${branch}`, `refs/heads/${branch}`]

    for (const candidate of candidates) {
      const { code, stdout } = yield* readGit(cwd, ['merge-base', candidate, 'HEAD'])

      if (code === 0 && branch !== undefined) {
        return { base: branch, commit: stdout.trim() }
      }
    }

    const head = yield* readGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])

    return {
      base: 'HEAD',
      commit: head.code === 0 ? head.stdout.trim() : yield* emptyTree(cwd),
    }
  })

export const readCheckoutDiff = (
  cwd: string,
  remote: string | null,
  observedDefault: string | undefined,
) =>
  Effect.gen(function* () {
    const { base, commit } = yield* baseOf(cwd, remote, observedDefault)

    const root = (yield* readGitOutput(cwd, ['rev-parse', '--show-toplevel'])).replace(/\n$/u, '')

    const tracked = parseDiff(
      yield* readGitOutput(
        root,
        [
          ...diffArguments,
          '--diff-filter=ACDMRT',
          '--find-renames',
          '--raw',
          '--patch',
          '-z',
          commit,
          '--',
        ],
        'latin1',
      ),
    )

    const listed = yield* readGitOutput(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    const paths = listed.split('\0').filter((path) => path !== '')
    const room = Math.max(0, listedFiles - tracked.length)

    const untracked = yield* Effect.forEach(
      paths.slice(0, room),
      (path, index) =>
        index < untrackedPatches
          ? untrackedFile(root, path)
          : Effect.succeed<DiffFile>({
              path,
              state: 'Added',
              additions: 0,
              deletions: 0,
              patch: null,
            }),
      { concurrency: 4 },
    )

    return {
      base,
      head: null,
      files: withinLimits([...tracked.slice(0, listedFiles), ...untracked]),
      total: tracked.length + paths.length,
    } satisfies DiffFiles
  })
