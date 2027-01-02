import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { jsonDigest } from './json-digest.ts'
import {
  durableWrite,
  snapshotGit,
  SnapshotGitFailure,
  snapshotGitText,
} from './run-snapshot-git.ts'

export const snapshotIdentity = {
  GIT_AUTHOR_NAME: 'Harness',
  GIT_AUTHOR_EMAIL: 'harness@localhost',
  GIT_COMMITTER_NAME: 'Harness',
  GIT_COMMITTER_EMAIL: 'harness@localhost',
}

export const capturedAtTrailer = 'Harness-Captured-At'
export const headMarkTrailer = 'Harness-Head-Moved-At'
export const headMovesLimit = 512

export const snapshotScope = (thread: ThreadId) =>
  `refs/harness/checkpoints/${jsonDigest(thread).slice(0, 32)}/ordinal/`

export const endRef = (thread: ThreadId, ordinal: number) => `${snapshotScope(thread)}${ordinal}`

export const startRef = (thread: ThreadId, ordinal: number) => `${endRef(thread, ordinal)}-start`

export const scopeOfRef = (ref: string) => ref.slice(0, ref.lastIndexOf('/') + 1)

export const snapshotCommit = (cwd: string, ref: string) =>
  snapshotGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    allowFailure: true,
  }).pipe(
    Effect.flatMap(({ code, stdout, output }) =>
      code === 0 || (code === 1 && !/^(?:error|fatal):/mu.test(output))
        ? Effect.succeed(stdout.trim() || undefined)
        : Effect.fail(new SnapshotGitFailure({ args: ['rev-parse', ref], code, output })),
    ),
  )

export const writeSnapshotRef = (cwd: string, ref: string, commit: string) =>
  snapshotGit(cwd, [...durableWrite, 'update-ref', ref, commit]).pipe(Effect.asVoid)

export const scopeRefs = (cwd: string, scope: string) =>
  snapshotGitText(cwd, ['for-each-ref', '--format=%(refname)', scope]).pipe(
    Effect.map((listed) => listed.split('\n').filter(Boolean)),
  )

const refBatch = 4096

export const deleteSnapshotRefs = Effect.fnUntraced(function* (
  cwd: string,
  refs: ReadonlyArray<string>,
) {
  for (let from = 0; from < refs.length; from += refBatch) {
    const batch = refs.slice(from, from + refBatch)

    const { code } = yield* snapshotGit(cwd, ['update-ref', '--stdin', '-z'], {
      input: batch.map((ref) => `delete ${ref}\0\0`).join(''),
      allowFailure: true,
    })

    if (code !== 0) {
      yield* Effect.forEach(batch, (ref) => snapshotGit(cwd, ['update-ref', '-d', ref]), {
        discard: true,
      })
    }
  }
})

export const readHeadMoves = (cwd: string) =>
  snapshotGitText(cwd, [
    '-c',
    'log.showSignature=false',
    'log',
    '--walk-reflogs',
    '-n',
    String(headMovesLimit),
    '--date=unix',
    '--format=%H %gd %gs',
    'HEAD',
    '--',
  ]).pipe(
    Effect.map((log) =>
      log.split('\n').flatMap((line) => {
        const [, to, at, reason] = /^([0-9a-f]+) HEAD@\{(\d+)\} (.*)$/u.exec(line) ?? []

        return to === undefined || at === undefined || reason === undefined
          ? []
          : [{ to, at, reason }]
      }),
    ),
    Effect.orElseSucceed(() => []),
  )

export type HeadMoves = Effect.Success<ReturnType<typeof readHeadMoves>>

export const headMarkOf = (moves: HeadMoves, head: string | undefined) => {
  const last = moves[0]

  return last !== undefined && last.to === head
    ? `${last.at} ${moves.filter((move) => move.at === last.at).length}`
    : undefined
}

export const readSnapshot = (cwd: string, ref: string) =>
  snapshotGitText(cwd, [
    '-c',
    'log.showSignature=false',
    'log',
    '--no-walk',
    '--format=%H %T %ct %P%n%B',
    `${ref}^{commit}`,
  ]).pipe(
    Effect.map((message) => {
      const [commit = '', tree = '', capturedAt = '', head = ''] = (
        message.split('\n', 1)[0] ?? ''
      ).split(' ')

      return commit === '' || tree === '' ? undefined : { commit, tree, capturedAt, head, message }
    }),
    Effect.catchTag('SnapshotGitFailure', () => Effect.succeed(undefined)),
  )

export type SavedSnapshot = NonNullable<Effect.Success<ReturnType<typeof readSnapshot>>>
