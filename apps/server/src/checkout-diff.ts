import type { DiffFile, DiffFiles } from '@harness/contracts/pull-request-detail'
import { Effect } from 'effect'

import {
  checkoutRoot,
  diffBase,
  listedFiles,
  rawFiles,
  trackedArguments,
  untrackedSlots,
  untrackedPatches,
  untrackedPaths,
} from './checkout-diff-source.ts'
import type { RawFile } from './checkout-diff-source.ts'
import { readGitRefs } from './checkout-refs.ts'
import { gitOutputLimit, readGit, readGitStream } from './git-read.ts'

const patchLimit = 400_000
const totalPatchLimit = 2_000_000
const maxUtf8BytesPerCodeUnit = 3
const maxPatchBytes = maxUtf8BytesPerCodeUnit * patchLimit

export const diffArguments = [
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

const patchKey = ({ status, from, path }: RawFile) =>
  status === 'R' || status === 'C'
    ? `${headerPath(from)}\n${headerPath(path)}`
    : `diff --git ${headerPath(`a/${from}`)} ${headerPath(`b/${path}`)}`

const decoded = (bytes: string) => Buffer.from(bytes, 'latin1').toString('utf8')

type KeepPatch = (patch: string | null) => string | null

class PatchSection {
  private hunks: string | null = ''
  private additions = 0
  private deletions = 0

  constructor(public key: string) {}

  line(line: string) {
    if (this.hunks === '' && !line.startsWith('@@ ')) {
      const moved = /^(?:rename|copy) (from|to) (.*)$/u.exec(line)

      if (moved) {
        this.key = moved[1] === 'from' ? (moved[2] ?? '') : `${this.key}\n${moved[2]}`
      }

      return
    }

    this.additions += Number(line.startsWith('+'))

    this.deletions += Number(line.startsWith('-'))

    if (this.hunks !== null) {
      const next = this.hunks === '' ? line : `${this.hunks}\n${line}`

      this.hunks = next.length > maxPatchBytes ? null : next
    }
  }

  finish(keep: KeepPatch) {
    return {
      additions: this.additions,
      deletions: this.deletions,
      patch: this.hunks ? keep(decoded(this.hunks)) : null,
    }
  }
}

type TrackedFile = RawFile & { section?: ReturnType<PatchSection['finish']> }

const trackedPatches = (listed: string, keep: KeepPatch) => {
  const tracked = new Map<string, TrackedFile>(
    rawFiles(listed).map((file) => [patchKey(file), file]),
  )

  let current: PatchSection | undefined
  let pending = ''

  const flush = () => {
    if (current === undefined) {
      return
    }

    const file = tracked.get(current.key)

    if (file && file.status !== 'T') {
      file.section = current.finish(keep)
    }
  }

  const line = (text: string) => {
    if (text.startsWith('diff --git ')) {
      flush()

      current = new PatchSection(text)
    } else {
      current?.line(text)
    }
  }

  const push = (text: string) => {
    const lines = text.split('\n')
    const rest = lines.pop() ?? ''

    for (const part of lines) {
      line(pending + part)

      pending = ''
    }

    pending += rest.slice(0, maxPatchBytes + 1 - pending.length)
  }

  const finish = () => {
    if (pending !== '') {
      line(pending)
    }

    flush()

    const files: Array<DiffFile> = []
    let total = 0

    for (const { status, from, path, section } of tracked.values()) {
      if (status === 'M' && section === undefined) {
        continue
      }

      total++

      if (files.length < listedFiles) {
        files.push({
          path: decoded(path),
          ...(status === 'R' && { previousPath: decoded(from) }),
          state: stateOf(status),
          ...(section ?? { additions: 0, deletions: 0, patch: null }),
        })
      }
    }

    return { files, total }
  }

  return { push, finish }
}

const parseDiff = async (stdout: AsyncIterable<Uint8Array>, keep: KeepPatch) => {
  let patches: ReturnType<typeof trackedPatches> | undefined
  const listed: Array<string> = []
  let size = 0
  let last = ''

  for await (const chunk of stdout) {
    const text = Buffer.from(chunk).toString('latin1')

    if (patches) {
      patches.push(text)

      continue
    }

    const combined = last + text
    const end = combined.indexOf('\0\0')
    const part = combined.slice(0, end)

    size += part.length

    if (size > gitOutputLimit) {
      throw new Error('Git file list exceeds its limit')
    }

    listed.push(part)

    if (end === -1) {
      last = combined.slice(-1)
    } else {
      patches = trackedPatches(listed.join(''), keep)

      listed.length = 0

      patches.push(combined.slice(end + 2))
    }
  }

  return patches?.finish() ?? { files: [], total: 0 }
}

export const checkoutPatches = () => {
  let remaining = totalPatchLimit

  const keep: KeepPatch = (patch) => {
    if (patch === null || patch.length > Math.min(patchLimit, remaining)) {
      return null
    }

    remaining -= patch.length

    return patch
  }

  return {
    tracked: (stdout: AsyncIterable<Uint8Array>) => parseDiff(stdout, keep),
    untracked: (file: DiffFile) => ({ ...file, patch: keep(file.patch) }),
  }
}

const untrackedFile = (cwd: string, path: string) =>
  readGit(cwd, [...diffArguments, '--no-index', '--', '/dev/null', path]).pipe(
    Effect.map(({ stdout }) => hunksOf(stdout)),
    Effect.orElseSucceed(() => null),
    Effect.map((patch): DiffFile => ({ path, state: 'Added', ...countsOf(patch), patch })),
  )

export const readCheckoutDiff = (
  cwd: string,
  remote: string | null,
  observedDefault: string | undefined,
) =>
  Effect.gen(function* () {
    const refs = yield* readGitRefs(cwd)
    const { base, commit } = yield* diffBase(cwd, refs, { remote, observedDefault })
    const root = yield* checkoutRoot(cwd)

    const patches = checkoutPatches()

    const tracked = yield* readGitStream(
      root,
      [...diffArguments, ...trackedArguments, '--patch', '-z', commit, '--'],
      patches.tracked,
    )

    const paths = yield* untrackedPaths(root)
    const room = untrackedSlots(tracked.total)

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
      files: [...tracked.files, ...untracked.map(patches.untracked)],
      total: tracked.total + paths.length,
    } satisfies DiffFiles
  })
