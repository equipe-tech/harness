import { homedir, platform, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { messageFilePosition } from '@harness/contracts/message-file'
import type { MessageFile } from '@harness/contracts/message-file'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option } from 'effect'
import type { Scope } from 'effect'
import { Mime } from 'effect/http'

import { within } from './checkout-access.ts'
import { existingWorktree } from './thread-creation.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const maximumBytes = 10 * 1024 * 1024

const denied = () => new WorkspaceError({ reason: 'NotFound' })

const reportExtension = /^\.(?:pdf|html?|txt|md|csv|tsv|png|apng|jpe?g|gif|webp|avif|bmp|ico)$/u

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

const reportReference = (path: string, encoded: string) => {
  const literal = RegExp.escape(path)

  const destination = encoded === path ? literal : `(?:${literal}|${RegExp.escape(encoded)})`

  const target = `(?:file://(?:localhost)?)?${destination}(?:${messageFilePosition.source})?`

  return new RegExp(
    [
      `(?:^|\\s)${target}(?=[.,;!]?(?:\\s|$))`,
      `(?<quote>["'\`])${target}\\k<quote>`,
      `<${target}>`,
      `\\(\\s*${target}(?:\\s+"[^"\\n]*")?\\s*\\)`,
      `\\[${target}\\]`,
    ].join('|'),
    'u',
  )
}

const referencedReport = (database: string, id: ThreadId, path: string) =>
  Effect.gen(function* () {
    if (
      !isAbsolute(path) ||
      /%[\da-f]{2}/iu.test(path) ||
      !reportExtension.test(extname(path).toLowerCase())
    ) {
      return false
    }

    const encoded = path.split('/').map(encodeURIComponent).join('/')
    const link = reportReference(path, encoded)

    return yield* ThreadStore.hasSavedAssistantReference(database, id, [path, encoded], (text) =>
      link.test(text),
    ).pipe(Effect.mapError(unavailable))
  })

const publicFile = (database: string, root: string, target: string) =>
  isAbsolute(root) &&
  dirname(root) !== root &&
  root !== homedir() &&
  !target.startsWith(physicalPath(database)) &&
  !relative(root, target).split(sep).some(privateSegment)

const allowedPath = (
  database: string,
  roots: ReadonlyArray<string>,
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
    const local = within(directory, target) && !roots.includes(directory)
    const root = local ? directory : roots.find((candidate) => within(candidate, target))

    if (root === undefined || !publicFile(database, root, target)) {
      return yield* denied()
    }

    if (!local && !(yield* referencedReport(database, id, path))) {
      return yield* denied()
    }

    return { path: target, temporary: !local }
  })

const regular = (info: FileSystem.File.Info) =>
  info.type === 'File' && Option.contains(info.nlink, 1n)

const sameFile = (entry: FileSystem.File.Info, opened: FileSystem.File.Info) =>
  entry.dev === opened.dev &&
  Option.isSome(entry.ino) &&
  Option.contains(opened.ino, entry.ino.value)

const ownedReport = (entry: FileSystem.File.Info) => {
  const user = process.getuid?.()

  return user === undefined || Option.contains(entry.uid, user)
}

const openMessageFile = (
  fs: FileSystem.FileSystem,
  { path, temporary }: { readonly path: string; readonly temporary: boolean },
) =>
  Effect.gen(function* () {
    if ((yield* fs.realPath(path)) !== path) {
      return yield* denied()
    }

    const entry = yield* fs.lstat(path)

    if (!regular(entry) || (temporary && !ownedReport(entry))) {
      return yield* denied()
    }

    const file = yield* fs.open(path, { flag: 'r', noFollow: platform() !== 'win32' })
    const info = yield* file.stat

    if (!regular(info) || !sameFile(entry, info) || (yield* fs.realPath(path)) !== path) {
      return yield* denied()
    }

    if (Number(info.size) > maximumBytes) {
      return yield* new WorkspaceError({ reason: 'AttachmentTooLarge' })
    }

    return { path, file, size: Number(info.size) }
  }).pipe(Effect.mapError((error) => (error instanceof WorkspaceError ? error : denied())))

type OpenFile = Effect.Success<ReturnType<typeof openMessageFile>>

const readContent = Effect.fnUntraced(function* ({
  path,
  file,
  size,
}: OpenFile): Effect.fn.Return<MessageFile, WorkspaceError> {
  const bytes = new Uint8Array(size)
  let offset = 0

  while (offset < size) {
    const count = yield* file.read(bytes.subarray(offset)).pipe(Effect.mapError(unavailable))

    if (count === 0) {
      return yield* unavailable()
    }

    offset += count
  }

  const name = basename(path)

  return { name, mediaType: mediaType(name), base64: bytes.toBase64() }
})

export const makeMessageFiles = (
  database: string,
  startReveal: (
    path: string,
  ) => Effect.Effect<Effect.Effect<void, WorkspaceError>, WorkspaceError, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const catalog = yield* ThreadCatalog
    const reclaim = yield* WorktreeReclaim

    const roots = (platform() === 'win32' ? [tmpdir()] : [tmpdir(), '/tmp']).map((root) =>
      physicalPath(resolve(root)),
    )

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

        return target.temporary || project === null || project === cwd
          ? yield* file
          : yield* reclaim.exclusive(
              existingWorktree(catalog, reclaim, project, cwd).pipe(Effect.andThen(file)),
            )
      })

    return {
      getMessageFile: (id: ThreadId, path: string) =>
        Effect.scoped(withFile(id, path, readContent)),
      revealMessageFile: (id: ThreadId, path: string) =>
        withFile(id, path, (file) => startReveal(file.path)).pipe(Effect.flatten, Effect.scoped),
    }
  })
