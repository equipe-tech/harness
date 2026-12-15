import { homedir, platform, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { messageFilePath, messageFilePosition } from '@harness/contracts/message-file'
import type { MessageFile } from '@harness/contracts/message-file'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option } from 'effect'
import type { Scope } from 'effect'
import { Mime } from 'effect/http'

import { within } from './checkout-access.ts'
import { checkDesktopReport, desktopRevealPath, readDesktopReport } from './desktop-report.ts'
import { messageFileHandle } from './message-file-handle.ts'
import { existingWorktree } from './thread-creation.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const maximumBytes = 10 * 1024 * 1024

const denied = () => new WorkspaceError({ reason: 'NotFound' })

const reportExtension = /^\.(?:pdf|zip|html?|txt|md|csv|tsv|png|apng|jpe?g|gif|webp|avif|bmp|ico)$/u

const sourceExtension =
  /^\.(?:[cm]?tsx?|jsx?|py|rs|go|java|rb|sh|zsh|bash|toml|sql|vue|svelte|c|cpp|h|hpp)$/u

const mediaType = (name: string) => {
  const extension = extname(name).toLowerCase()

  if (extension === '.ico') {
    return 'image/vnd.microsoft.icon'
  }

  return sourceExtension.test(extension)
    ? 'text/plain'
    : Option.getOrElse(Mime.getType(name), () => 'application/octet-stream')
}

const physicalPath = (path: string) =>
  platform() === 'darwin' ? path.replace(/^\/(tmp|var)(?=\/|$)/u, '/private/$1') : path

const invalidPath = (path: string) =>
  path.length > 4096 ||
  path.trim() === '' ||
  !path.isWellFormed() ||
  /[\p{Cc}\p{Cf}]/u.test(path) ||
  /^(?:[/\\]{2}|~)/u.test(path) ||
  /(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(path) ||
  /[/\\]\.?$/u.test(path) ||
  (sep === '/' ? /[:\\]/u.test(path) : path.replace(/^[a-z]:[/\\]/iu, '').includes(':'))

const privateSegment = (segment: string) =>
  segment.startsWith('.') ||
  /(?:^|[._-])(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials?|secrets?|passwords?|tokens?|api[_-]?key)(?:[._-]|$)/iu.test(
    segment,
  ) ||
  /^auth\.json$/iu.test(segment) ||
  /\.(?:env|pem|key|pfx|p12|jks|kdbx|sqlite3?|db|session-key)(?:[.-]|$)/iu.test(segment)

const position = new RegExp(`${messageFilePosition.source}$`, 'u')

const reportDestinations = [
  /<(?<url>(?:file:\/\/(?:localhost)?)?\/[^<>\n]+)>/giu,
  /(?<quote>["'`])(?<url>(?:file:\/\/(?:localhost)?)?\/[^\n]*?)\k<quote>/giu,
  /\(\s*(?<link>(?:file:\/\/(?:localhost)?)?\/(?:[^()\n]|\([^()\n]*\))+)\)/giu,
  /\[(?<url>(?:file:\/\/(?:localhost)?)?\/[^\]\n]+)\]/giu,
  /(?:^|\s)(?<url>(?:file:\/\/(?:localhost)?)?\/\S+?)(?=[.,;!]?(?:\s|$))/giu,
]

const reportReference = (path: string) => {
  const target = `(?:file://(?:localhost)?)?${RegExp.escape(path)}(?:${messageFilePosition.source})?`

  const literal = new RegExp(
    [
      `(?:^|\\s)${target}(?=[.,;!]?(?:\\s|$))`,
      `(?<quote>["'\`])${target}\\k<quote>`,
      `<${target}>`,
      `\\(\\s*${target}(?:\\s+"[^"\\n]*")?\\s*\\)`,
      `\\[${target}\\]`,
    ].join('|'),
    'u',
  )

  return (text: string) => {
    if (!path.includes('%') && literal.test(text)) {
      return true
    }

    return (
      text.includes('%') &&
      reportDestinations.some((pattern) =>
        text.matchAll(pattern).some(({ groups }) => {
          const url = groups?.['url'] ?? groups?.['link']?.trimEnd().replace(/\s+"[^"\n]*"$/u, '')

          return url !== undefined && messageFilePath(url.replace(position, '')) === path
        }),
      )
    )
  }
}

const referencedReport = (database: string, id: ThreadId, path: string, desktop: boolean) =>
  Effect.gen(function* () {
    if (
      !isAbsolute(path) ||
      /%[\da-f]{2}/iu.test(path) ||
      !reportExtension.test(extname(path).toLowerCase())
    ) {
      return yield* denied()
    }

    const reference = yield* ThreadStore.savedAssistantReference(
      database,
      id,
      [path, '%'],
      reportReference(path),
    ).pipe(Effect.mapError(unavailable))

    const { startedAt, recordedAt } = yield* Effect.fromOption(reference).pipe(
      Effect.mapError(denied),
    )

    if (!desktop) {
      return { scope: 'Temporary' } as const
    }

    if (startedAt === null || recordedAt === null) {
      return yield* denied()
    }

    return { scope: 'Desktop', startedAt, recordedAt } as const
  })

const publicFile = (database: string, root: string, target: string) =>
  isAbsolute(root) &&
  dirname(root) !== root &&
  !target.startsWith(physicalPath(database)) &&
  !relative(root, target).split(sep).some(privateSegment)

type ReportRoots = {
  readonly home: string
  readonly desktop: string
  readonly temporary: ReadonlyArray<string>
}

const localRoot = (roots: ReportRoots, directory: string) =>
  directory !== roots.home &&
  dirname(directory) !== directory &&
  !roots.temporary.includes(directory)

const allowedPath = (
  database: string,
  roots: ReportRoots,
  id: ThreadId,
  cwd: string,
  path: string,
) =>
  Effect.gen(function* () {
    if (invalidPath(path) || !isAbsolute(cwd)) {
      return yield* denied()
    }

    const directory = physicalPath(resolve(cwd))
    const target = physicalPath(resolve(cwd, path))
    const local = localRoot(roots, directory) && within(directory, target)

    const root = local
      ? directory
      : [roots.desktop, ...roots.temporary].find((candidate) => within(candidate, target))

    if (root === undefined || root === roots.home || !publicFile(database, root, target)) {
      return yield* denied()
    }

    if (local) {
      return { path: target, scope: 'Local' } as const
    }

    const report = yield* referencedReport(database, id, path, root === roots.desktop)

    return { path: target, ...report }
  })

type FileTarget = Effect.Success<ReturnType<typeof allowedPath>>

const allowedEntry = (target: FileTarget, entry: FileSystem.File.Info) => {
  const user = process.getuid?.()

  return (
    entry.type === 'File' &&
    Option.contains(entry.nlink, 1n) &&
    (target.scope === 'Local' || user === undefined || Option.contains(entry.uid, user))
  )
}

const openMessageFile = (fs: FileSystem.FileSystem, target: FileTarget) =>
  Effect.gen(function* () {
    const { path } = target
    const entry = yield* fs.lstat(path)

    if (!allowedEntry(target, entry)) {
      return yield* denied()
    }

    const file = yield* messageFileHandle(path)
    const stat = Effect.tryPromise({ try: () => file.stat({ bigint: true }), catch: denied })
    const info = yield* stat

    const sameFile = entry.dev === info.dev && Option.contains(entry.ino, info.ino)

    if (!info.isFile() || info.nlink !== 1n || !sameFile || (yield* fs.realPath(path)) !== path) {
      return yield* denied()
    }

    if (target.scope === 'Desktop') {
      yield* checkDesktopReport(target, info)
    }

    if (Number(info.size) > maximumBytes) {
      return yield* new WorkspaceError({ reason: 'AttachmentTooLarge' })
    }

    const revealPath =
      target.scope === 'Desktop' ? yield* desktopRevealPath(fs, info.dev, info.ino) : path

    return { path, file, target, info, stat, revealPath }
  }).pipe(Effect.mapError((error) => (error instanceof WorkspaceError ? error : denied())))

type OpenFile = Effect.Success<ReturnType<typeof openMessageFile>>

const readContent = Effect.fnUntraced(function* ({
  path,
  file,
  info,
  target,
  revealPath,
}: OpenFile): Effect.fn.Return<MessageFile, WorkspaceError> {
  const size = Number(info.size)
  const bytes = new Uint8Array(size)
  let offset = 0

  while (offset < size) {
    const { bytesRead: count } = yield* Effect.tryPromise({
      try: () => file.read(bytes.subarray(offset)),
      catch: unavailable,
    })

    if (count === 0) {
      return yield* target.scope === 'Desktop' ? denied() : unavailable()
    }

    offset += count
  }

  const name = basename(path)

  return {
    name,
    mediaType: mediaType(name),
    base64: bytes.toBase64(),
    ...(target.scope === 'Desktop' && { canReveal: revealPath !== undefined }),
  }
})

export const makeMessageFiles = (
  database: string,
  startReveal: (
    path: string,
  ) => Effect.Effect<Effect.Effect<void, WorkspaceError>, WorkspaceError, Scope.Scope>,
  home = homedir(),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const catalog = yield* ThreadCatalog
    const reclaim = yield* WorktreeReclaim

    const roots = {
      home: physicalPath(resolve(home)),
      desktop: physicalPath(resolve(home, 'Desktop')),
      temporary: (platform() === 'win32' ? [tmpdir()] : [tmpdir(), '/tmp']).map((root) =>
        physicalPath(resolve(root)),
      ),
    }

    const withFile = <A>(
      id: ThreadId,
      path: string,
      use: (file: OpenFile) => Effect.Effect<A, WorkspaceError, Scope.Scope>,
    ) =>
      Effect.gen(function* () {
        const thread = yield* catalog.find(id).pipe(Effect.mapError(unavailable))

        if (Option.isNone(thread)) {
          return yield* denied()
        }

        const { cwd, project } = thread.value
        const target = yield* allowedPath(database, roots, id, cwd, path)
        const file = openMessageFile(fs, target).pipe(Effect.flatMap(use))

        return target.scope !== 'Local' || project === null || project === cwd
          ? yield* file
          : yield* reclaim.exclusive(
              existingWorktree(catalog, reclaim, project, cwd).pipe(Effect.andThen(file)),
            )
      })

    return {
      getMessageFile: (id: ThreadId, path: string) =>
        Effect.scoped(
          withFile(id, path, (opened) =>
            opened.target.scope === 'Desktop'
              ? readDesktopReport(opened.target, opened.info, readContent(opened), opened.stat)
              : readContent(opened),
          ),
        ),
      revealMessageFile: (id: ThreadId, path: string) =>
        withFile(id, path, ({ revealPath }) =>
          revealPath === undefined ? Effect.fail(denied()) : startReveal(revealPath),
        ).pipe(Effect.flatten, Effect.scoped),
    }
  })
