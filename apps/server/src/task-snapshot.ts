import { join } from 'node:path'

import type { IsolatedTask } from '@harness/agent-loop/task-checkouts'
import type { ThreadId } from '@harness/contracts/ids'
import { ByteSize, Data, Effect, FileSystem, Option } from 'effect'

import { git } from './git-checkout.ts'
import { jsonDigest } from './json-digest.ts'

export class TaskCheckoutRefused extends Data.TaggedError('TaskCheckoutRefused')<{
  readonly message: string
}> {}

const maxUntrackedFiles = 4096
const maxUntrackedBytes = ByteSize.mebibytes(128)
const listedFiles = 50

const identity = {
  GIT_AUTHOR_NAME: 'Harness',
  GIT_AUTHOR_EMAIL: 'harness@localhost',
  GIT_COMMITTER_NAME: 'Harness',
  GIT_COMMITTER_EMAIL: 'harness@localhost',
}

export const failureText = (error: unknown) => {
  if (typeof error !== 'object' || error === null) {
    return String(error)
  }

  if ('output' in error) {
    return String(error.output)
  }

  return 'message' in error ? String(error.message).replace(/\.$/u, '') : String(error)
}

export const taskRefs = ({ worker, runId, toolCallId }: IsolatedTask) => {
  const task = jsonDigest([runId, toolCallId]).slice(0, 16)

  return {
    start: `refs/harness/tasks/${worker}/${task}/start`,
    base: `refs/harness/tasks/${worker}/${task}/base`,
    result: `refs/harness/tasks/${worker}/${task}/result`,
  }
}

export const readRef = (repository: string, ref: string) =>
  git(repository, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).pipe(Effect.option)

export const createRef = (repository: string, ref: string, commit: string) =>
  git(repository, ['update-ref', ref, commit, '']).pipe(
    Effect.as(commit),
    Effect.catch((error) =>
      readRef(repository, ref).pipe(
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(error), onSome: Effect.succeed })),
      ),
    ),
  )

export const treeOf = (directory: string, commit: string) =>
  git(directory, ['rev-parse', '--verify', `${commit}^{tree}`])

const stagedTree = Effect.fnUntraced(function* (directory: string, index?: string) {
  const env = index === undefined ? undefined : { GIT_INDEX_FILE: index }

  yield* git(directory, ['add', '-A', '--sparse'], undefined, env)

  const entries = yield* git(directory, ['ls-files', '--stage', '-z'], undefined, env)

  const nested = entries
    .split('\0')
    .flatMap((entry) => (entry.startsWith('160000 ') ? [entry.slice(entry.indexOf('\t') + 1)] : []))

  if (nested.length > 0) {
    return yield* new TaskCheckoutRefused({
      message: `isolate does not support submodules or nested repositories: ${nested.slice(0, 5).join(', ')}.`,
    })
  }

  return yield* git(directory, ['write-tree'], undefined, env)
})

const prepareCommit = Effect.fnUntraced(function* (
  directory: string,
  tree: string,
  parent: Option.Option<string>,
) {
  if (Option.isSome(parent) && (yield* treeOf(directory, parent.value)) === tree) {
    return () => Effect.succeed(parent.value)
  }

  const parents = Option.match(parent, { onNone: () => [], onSome: (head) => ['-p', head] })

  return (message: string) =>
    git(directory, ['commit-tree', tree, ...parents, '-m', message], undefined, identity)
})

const commitTree = Effect.fnUntraced(function* (directory: string, tree: string, message: string) {
  const commit = yield* prepareCommit(directory, tree, yield* readRef(directory, 'HEAD'))

  return yield* commit(message)
})

const boundUntracked = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const listed = yield* git(root, ['ls-files', '--others', '--exclude-standard', '-z'])
  const paths = listed.split('\0').filter(Boolean)
  let bytes = 0n

  for (const path of paths.slice(0, maxUntrackedFiles)) {
    bytes += (yield* fs.lstat(join(root, path))).size
  }

  if (paths.length > maxUntrackedFiles || bytes > maxUntrackedBytes) {
    return yield* new TaskCheckoutRefused({
      message: `The checkout has more than ${maxUntrackedFiles} untracked files or 128 MiB of them. Ignore or remove some, or delegate without isolate.`,
    })
  }
})

const copyIndex = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-index-' })
  const copy = join(scratch, 'index')

  const index = yield* git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])

  if (yield* fs.exists(index)) {
    const { atime, mtime } = yield* fs.stat(index)

    yield* fs.copyFile(index, copy)

    if (Option.isSome(atime) && Option.isSome(mtime)) {
      yield* fs.utimes(copy, atime.value, mtime.value)
    }
  }

  return copy
})

const changedCheckout = () =>
  new TaskCheckoutRefused({
    message: 'The coordinator checkout changed during delegation. Try again.',
  })

const checkoutIdentity = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem

  const info = yield* fs.stat(path).pipe(
    Effect.mapError(({ reason }) =>
      reason._tag === 'PermissionDenied'
        ? new TaskCheckoutRefused({
            message:
              'Cannot inspect the coordinator checkout. Check its permissions and try again.',
          })
        : changedCheckout(),
    ),
  )

  if (info.type !== 'Directory' || Option.isNone(info.ino)) {
    return yield* changedCheckout()
  }

  return [String(info.dev), String(info.ino.value)]
})

const locateCheckout = Effect.fnUntraced(function* (directory: string) {
  const located = yield* git(directory, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-common-dir',
    '--absolute-git-dir',
    '--show-prefix',
  ]).pipe(
    Effect.mapError(
      () =>
        new TaskCheckoutRefused({
          message: 'isolate needs a Git repository with a working tree.',
        }),
    ),
  )

  const [root = '', repository = '', admin = '', ...prefix] = located.split('\n')

  const directories = yield* Effect.forEach(
    new Set([directory, root, repository, admin]),
    checkoutIdentity,
  )

  return {
    root,
    repository,
    prefix: prefix.join('\n').replace(/\/$/u, ''),
    key: jsonDigest([directory, located, directories]),
  }
})

const snapshotCheckout = Effect.fnUntraced(function* (root: string) {
  if ((yield* git(root, ['ls-files', '--unmerged', '-z'])) !== '') {
    return yield* new TaskCheckoutRefused({
      message: 'The checkout has unmerged files. Resolve them before you delegate with isolate.',
    })
  }

  yield* boundUntracked(root)

  const tree = yield* stagedTree(root, yield* copyIndex(root))
  const head = yield* git(root, ['rev-parse', '--revs-only', 'HEAD^{commit}'])
  const parent = head === '' ? Option.none<string>() : Option.some(head)

  return yield* prepareCommit(root, tree, parent)
}, Effect.scoped)

export const makeResponseSnapshot = () => {
  let captured:
    | {
        readonly key: string
        readonly commit: Effect.Success<ReturnType<typeof snapshotCheckout>>
      }
    | undefined

  return Effect.fnUntraced(function* (directory: string, message: string) {
    const { root, repository, prefix, key } = yield* locateCheckout(directory)

    if (captured === undefined) {
      const commit = yield* snapshotCheckout(root)

      if ((yield* locateCheckout(directory)).key !== key) {
        return yield* changedCheckout()
      }

      captured = { key, commit }
    } else if (captured.key !== key) {
      return yield* changedCheckout()
    }

    return { root, repository, prefix, commit: yield* captured.commit(message) }
  })
}

const finishHead = (worktree: string, result: string) =>
  git(worktree, ['diff-index', '--cached', '--quiet', result]).pipe(
    Effect.andThen(git(worktree, ['update-ref', '--no-deref', 'HEAD', result, `${result}^`])),
    Effect.ignore,
  )

export const captureResult = Effect.fnUntraced(function* (
  repository: string,
  worktree: string | undefined,
  { head, ref, message }: { readonly head: string; readonly ref: string; readonly message: string },
) {
  const saved = yield* readRef(repository, ref)

  if (Option.isSome(saved)) {
    if (worktree !== undefined) {
      yield* finishHead(worktree, saved.value)
    }

    return saved.value
  }

  const tree = worktree === undefined ? undefined : yield* stagedTree(worktree)

  const commit =
    worktree === undefined || tree === undefined ? head : yield* commitTree(worktree, tree, message)

  const result = yield* createRef(repository, ref, commit)

  if (worktree !== undefined && tree === (yield* treeOf(worktree, result))) {
    yield* git(worktree, ['update-ref', '--no-deref', 'HEAD', result])
  }

  return result
})

export const preserveWorktree = Effect.fnUntraced(function* (
  worktree: string,
  saved: string,
  worker: ThreadId,
) {
  const tree = yield* stagedTree(worktree)
  const commit = yield* commitTree(worktree, tree, `harness: unsaved work of worker ${worker}`)

  if (commit !== saved) {
    yield* createRef(worktree, `refs/harness/tasks/${worker}/removed/${commit}`, commit)

    yield* git(worktree, ['update-ref', '--no-deref', 'HEAD', commit])
  }

  return commit
})

const quoted = (path: string) => `'${path.replaceAll("'", String.raw`'\''`)}'`

export const integrationCommand = (root: string, base: string, result: string) =>
  `git diff --binary --unified=3 --no-color --no-ext-diff --no-textconv --no-relative --src-prefix=a/ --dst-prefix=b/ ${base} ${result} | git -C ${quoted(root)} apply --whitespace=nowarn`

export const changedFiles = (repository: string, base: string, result: string) =>
  git(repository, [
    'diff',
    '--name-status',
    '--no-renames',
    '--no-ext-diff',
    '-z',
    base,
    result,
  ]).pipe(
    Effect.map((output) => {
      const fields = output.split('\0').filter(Boolean)

      const files = Array.from(
        { length: fields.length / 2 },
        (_, index) => `${fields[index * 2]} ${fields[index * 2 + 1]}`,
      )

      const listed = files.slice(0, listedFiles)
      const rest = files.length - listed.length

      return {
        count: files.length,
        lines: rest === 0 ? listed : [...listed, `and ${rest} more`],
      }
    }),
  )

const earlierNote = (
  base: string,
  start: string,
  { count, lines }: Effect.Success<ReturnType<typeof changedFiles>>,
) =>
  `This command also includes changes of earlier tasks of this worker that no reply reported to you. If you already applied any of them, do not run the command unchanged. Replace ${base} with ${start} in it only if every one of these earlier changes is already in your checkout, because that leaves all of them out. If only some are there, add the missing ones yourself.\nEarlier changes (${count}), all listed by git diff --name-status ${base} ${start}:\n${lines.join('\n')}`

export const carriedWork = Effect.fnUntraced(function* (
  repository: string,
  refs: ReturnType<typeof taskRefs>,
  base: string,
) {
  const start = Option.getOrUndefined(yield* readRef(repository, refs.start))

  return start === undefined
    ? undefined
    : earlierNote(base, start, yield* changedFiles(repository, base, start))
})
