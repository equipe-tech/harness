import { Data, Effect, FileSystem, Option } from 'effect'

export class UntrustedServerFile extends Data.TaggedError('UntrustedServerFile')<{
  readonly path: string
}> {
  override get message() {
    return `Harness does not trust ${JSON.stringify(this.path)}. It must belong to you, and no other user may read or change it.`
  }
}

const privateFileSize = 4096

const isPrivate = (info: FileSystem.File.Info) => {
  const user = process.getuid?.()

  return (
    (info.mode & 0o077) === 0 && (user === undefined || Option.getOrUndefined(info.uid) === user)
  )
}

export const requirePrivateDirectory = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(path)

  if (info.type !== 'Directory' || !isPrivate(info)) {
    return yield* new UntrustedServerFile({ path })
  }
})

const openPrivate = (path: string, options: { readonly flag: 'r' | 'a'; readonly mode?: number }) =>
  FileSystem.FileSystem.use((fs) => fs.open(path, { ...options, noFollow: true })).pipe(
    Effect.catchIf(
      ({ reason }) => reason._tag === 'BadResource' || reason._tag === 'PermissionDenied',
      () => Effect.fail(new UntrustedServerFile({ path })),
    ),
  )

export const readPrivateFile = (path: string) =>
  Effect.gen(function* () {
    const file = yield* openPrivate(path, { flag: 'r' })
    const info = yield* file.stat

    if (info.type !== 'File' || Number(info.size) > privateFileSize || !isPrivate(info)) {
      return yield* new UntrustedServerFile({ path })
    }

    const bytes = yield* file.readAlloc(privateFileSize)

    return Option.getOrElse(bytes, () => new Uint8Array())
  }).pipe(Effect.scoped)

const openAppend = Effect.fnUntraced(function* (path: string) {
  const file = yield* openPrivate(path, { flag: 'a', mode: 0o600 })
  const info = yield* file.stat

  if (info.type !== 'File' || !isPrivate(info)) {
    return yield* new UntrustedServerFile({ path })
  }

  return file
})

export const claimPrivateFile = (path: string) =>
  openAppend(path).pipe(Effect.asVoid, Effect.scoped)

export const appendPrivateFile = (path: string, text: string) =>
  openAppend(path).pipe(
    Effect.flatMap((file) => file.writeAll(new TextEncoder().encode(text))),
    Effect.scoped,
  )
