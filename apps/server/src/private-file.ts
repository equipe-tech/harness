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

export const readPrivateFile = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const file = yield* fs.open(path, { flag: 'r', noFollow: true }).pipe(
      Effect.catchIf(
        ({ reason }) => reason._tag === 'BadResource' || reason._tag === 'PermissionDenied',
        () => Effect.fail(new UntrustedServerFile({ path })),
      ),
    )

    const info = yield* file.stat

    if (info.type !== 'File' || Number(info.size) > privateFileSize || !isPrivate(info)) {
      return yield* new UntrustedServerFile({ path })
    }

    const bytes = yield* file.readAlloc(privateFileSize)

    return Option.getOrElse(bytes, () => new Uint8Array())
  }).pipe(Effect.scoped)

export const appendPrivateFile = (path: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const file = yield* fs.open(path, { flag: 'a', mode: 0o600, noFollow: true }).pipe(
      Effect.catchIf(
        ({ reason }) => reason._tag === 'BadResource' || reason._tag === 'PermissionDenied',
        () => Effect.fail(new UntrustedServerFile({ path })),
      ),
    )

    const info = yield* file.stat

    if (info.type !== 'File' || !isPrivate(info)) {
      return yield* new UntrustedServerFile({ path })
    }

    yield* file.writeAll(new TextEncoder().encode(text))
  }).pipe(Effect.scoped)
