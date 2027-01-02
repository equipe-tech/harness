import { Array as Arr, Effect } from 'effect'

import type { SnapshotRange } from './run-snapshot-capture.ts'
import { listedRecords, snapshotGit } from './run-snapshot-git.ts'
import { headMovesLimit } from './run-snapshot-refs.ts'

const outputLimit = 64 * 1024 * 1024
const rootsPerCall = 256

const movedOnly =
  /^(?:$|(?:checkout|reset|branch|clone|fetch)\b|[^:]*\((?:start|finish|abort|reset)\): |(?:merge|pull|rebase|cherry-pick)\b[^()]*: fast-forward$)/iu

const lines = (cwd: string, args: ReadonlyArray<string>, input?: string, timeout?: number) =>
  snapshotGit(cwd, ['-c', 'log.showSignature=false', ...args], {
    limit: outputLimit,
    ...(input !== undefined && { input }),
    ...(timeout !== undefined && { timeout }),
  }).pipe(Effect.map(({ stdout }) => stdout.split('\n').filter((line) => line !== '')))

const paths = (cwd: string, args: ReadonlyArray<string>, input?: string) =>
  snapshotGit(
    cwd,
    [
      '-c',
      'diff.relative=false',
      '-c',
      'log.showSignature=false',
      ...args,
      '--name-only',
      '-z',
      '--no-renames',
      '--ignore-submodules=none',
      '--no-ext-diff',
    ],
    { limit: outputLimit, ...(input !== undefined && { input }) },
  ).pipe(Effect.map(({ stdout }) => listedRecords(stdout)))

const commitPaths = (cwd: string, args: ReadonlyArray<string>, input?: string) =>
  paths(cwd, ['log', ...args, '--format=', '--diff-merges=remerge'], input)

const reflogEntry = (line: string) => {
  const [commit = '', selector = '', ...subject] = line.split(' ')

  return { commit, fetched: selector.startsWith('refs/remotes/'), subject: subject.join(' ') }
}

const createdHere = ({ fetched, subject }: ReturnType<typeof reflogEntry>) =>
  !fetched && !movedOnly.test(subject)

const refsContaining = Effect.fnUntraced(function* (
  cwd: string,
  commits: ReadonlySet<string>,
  namespace: 'refs/remotes' | 'refs/heads',
) {
  const listed = yield* lines(
    cwd,
    ['rev-list', '--no-walk=unsorted', '--parents', '--stdin'],
    `${[...commits].join('\n')}\n`,
  )

  const roots = listed.flatMap((line) => {
    const [commit = '', ...parents] = line.split(' ')

    return parents.some((parent) => commits.has(parent)) ? [] : [commit]
  })

  const refs = yield* Effect.forEach(Arr.chunksOf(roots, rootsPerCall), (chunk) =>
    lines(cwd, [
      'for-each-ref',
      '--format=%(refname)',
      ...chunk.flatMap((commit) => ['--contains', commit]),
      namespace,
    ]),
  )

  return [...new Set(refs.flat())]
})

const walkReflogs = (
  cwd: string,
  since: string,
  revisions: ReadonlyArray<string>,
  refs: ReadonlyArray<string>,
) =>
  lines(
    cwd,
    [
      'log',
      '--walk-reflogs',
      ...revisions,
      `--max-age=${since}`,
      '--format=%H %gD %gs',
      '--ignore-missing',
      '--stdin',
    ],
    `${refs.join('\n')}\n`,
  ).pipe(Effect.map((entries) => entries.map(reflogEntry)))

const importedCommits = Effect.fnUntraced(function* (
  cwd: string,
  { fromCapturedAt, startHead }: SnapshotRange,
  candidates: ReadonlySet<string>,
) {
  const remote = yield* refsContaining(cwd, candidates, 'refs/remotes')

  if (remote.length === 0) {
    return new Set<string>()
  }

  const tips = (yield* walkReflogs(cwd, fromCapturedAt, [], remote)).flatMap((entry) =>
    entry.fetched && entry.subject !== 'update by push' ? [entry.commit] : [],
  )

  if (tips.length === 0) {
    return new Set<string>()
  }

  const reached = yield* lines(
    cwd,
    ['rev-list', `--max-age=${fromCapturedAt}`, '--stdin'],
    `${[...tips, `^${startHead}`].join('\n')}\n`,
  )

  const fetched = new Set(reached.filter((commit) => candidates.has(commit)))

  if (fetched.size === 0) {
    return fetched
  }

  const local = yield* refsContaining(cwd, fetched, 'refs/heads')
  const entries = yield* walkReflogs(cwd, fromCapturedAt, ['--exclude=refs/*', '--all'], local)
  const own = new Set(entries.filter(createdHere).map(({ commit }) => commit))

  return new Set([...fetched].filter((commit) => !own.has(commit)))
})

const locallyCreated = (cwd: string, since: string) =>
  lines(
    cwd,
    [
      'log',
      '--walk-reflogs',
      `--max-count=${headMovesLimit}`,
      'HEAD',
      `--since=@${since}`,
      '--format=%H %gD %gs',
    ],
    undefined,
    1000,
  ).pipe(
    Effect.map(
      (entries) =>
        new Set(
          entries
            .map(reflogEntry)
            .filter(createdHere)
            .map(({ commit }) => commit),
        ),
    ),
    Effect.orElseSucceed(() => new Set<string>()),
  )

const ownCommits = Effect.fnUntraced(function* (
  cwd: string,
  range: SnapshotRange,
  recent: ReadonlyArray<string>,
) {
  if (recent.length === 0) {
    return []
  }

  const local =
    recent.length <= headMovesLimit
      ? yield* locallyCreated(cwd, range.fromCapturedAt)
      : new Set<string>()

  const unproven = new Set(recent.filter((commit) => !local.has(commit)))

  const imported =
    unproven.size === 0
      ? unproven
      : yield* importedCommits(cwd, range, unproven).pipe(
          Effect.orElseSucceed(() => new Set<string>()),
        )

  return recent.filter((commit) => !imported.has(commit))
})

export const authoredPaths = Effect.fnUntraced(function* (cwd: string, range: SnapshotRange) {
  const { from, to, fromCapturedAt, startHead, endHead } = range

  if (startHead === '' || endHead === '' || startHead === endHead) {
    return undefined
  }

  const [recent, ...changed] = yield* Effect.all(
    [
      lines(cwd, ['rev-list', `--max-age=${fromCapturedAt}`, `${startHead}..${endHead}`]),
      paths(cwd, ['diff', startHead, from]),
      paths(cwd, ['diff', endHead, to]),
      commitPaths(cwd, [`${endHead}..${startHead}`]),
    ],
    { concurrency: 'unbounded' },
  )

  const own = yield* ownCommits(cwd, range, recent)

  const committed =
    own.length === 0
      ? []
      : yield* commitPaths(cwd, ['--no-walk=unsorted', '--stdin'], `${own.join('\n')}\n`)

  return new Set([...changed.flat(), ...committed])
})
