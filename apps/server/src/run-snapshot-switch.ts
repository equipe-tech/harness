import { Effect } from 'effect'

import { durableWrite, indexConfig, snapshotGit, snapshotGitText } from './run-snapshot-git.ts'
import { updateIndex } from './run-snapshot-index-claim.ts'
import type { Scratch } from './run-snapshot-objects.ts'
import { headMarkTrailer, headMovesLimit, snapshotIdentity } from './run-snapshot-refs.ts'
import type { HeadMoves, SavedSnapshot } from './run-snapshot-refs.ts'
import type { SnapshotRepository } from './run-snapshot-repository.ts'

const markPattern = new RegExp(`^${headMarkTrailer}: (\\d+) (\\d+)$`, 'mu')
const changeLimit = 64 * 1024 * 1024

const switchesSince = (moves: HeadMoves, { message, head }: SavedSnapshot) => {
  const [, markedAt, markedCount] = markPattern.exec(message) ?? []
  const oldest = moves.findLastIndex((move) => move.at === markedAt)
  const since = oldest === headMovesLimit - 1 ? -1 : oldest - Number(markedCount) + 1

  if (moves[since]?.to !== head) {
    return []
  }

  return moves
    .slice(0, since)
    .map((move, index) => ({ ...move, from: moves[index + 1]?.to ?? '' }))
    .filter(({ reason, from, to }) => reason.startsWith('checkout: moving from ') && from !== to)
    .toReversed()
}

const isGitlink = (record: string) => /^:(?:160000 |[0-7]{6} 160000 )/u.test(record)

const applySwitch = Effect.fnUntraced(function* (
  cwd: string,
  scratch: Scratch,
  from: string,
  to: string,
) {
  const { stdout } = yield* snapshotGit(
    cwd,
    ['diff-tree', '-r', '-z', '--no-renames', '--no-abbrev', from, to],
    { limit: changeLimit, encoding: 'latin1' },
  )

  const fields = stdout.split('\0')

  const entries = fields.flatMap((record, index) => {
    const [, mode, oid] = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) [A-Z]$/u.exec(record) ?? []

    return mode === undefined || isGitlink(record) ? [] : [`${mode} ${oid}\t${fields[index + 1]}`]
  })

  if (entries.length > 0) {
    yield* updateIndex(cwd, scratch, entries, 'latin1')
  }
})

export const writeTree = (cwd: string, scratch: Scratch) =>
  snapshotGitText(cwd, [...indexConfig, ...durableWrite, 'write-tree'], {
    env: scratch.environment,
  })

export const switchedStart = Effect.fnUntraced(
  function* (
    { cwd }: SnapshotRepository,
    scratch: Scratch,
    moves: HeadMoves,
    previous: SavedSnapshot,
    ref: string,
  ) {
    const switches = switchesSince(moves, previous)
    const landedOn = switches.at(-1)?.to

    if (landedOn === undefined) {
      return undefined
    }

    yield* snapshotGit(
      cwd,
      [...indexConfig, '-c', 'index.sparse=false', 'read-tree', previous.tree],
      { env: scratch.environment },
    )

    for (const { from, to } of switches) {
      yield* applySwitch(cwd, scratch, from, to)
    }

    const tree = yield* writeTree(cwd, scratch)

    if (tree === previous.tree) {
      return undefined
    }

    const message = `harness checkpoint run start ref=${ref}`

    const commit = yield* snapshotGitText(
      cwd,
      [...durableWrite, 'commit-tree', tree, '-p', landedOn, '-p', previous.commit, '-m', message],
      {
        env: {
          ...scratch.environment,
          ...snapshotIdentity,
          GIT_COMMITTER_DATE: `${previous.capturedAt} +0000`,
        },
      },
    )

    return { commit, tree, landedOn }
  },
  (effect) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logWarning('Could not place a branch switch in a run', { error }),
      ),
      Effect.orElseSucceed(() => undefined),
    ),
)
