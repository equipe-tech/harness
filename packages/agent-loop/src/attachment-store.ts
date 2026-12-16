import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join, parse } from 'node:path'

import {
  AttachmentId,
  attachmentSizeLimit,
  detectImageMediaType,
  InputAttachment,
} from '@harness/contracts/input-attachment'
import type { AttachmentRejection, AttachmentUpload } from '@harness/contracts/input-attachment'
import { Clock, Context, Data, Duration, Effect, FileSystem, Layer, Option } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { threadDatabaseWriter } from './thread-database.ts'

export class AttachmentError extends Data.TaggedError('AttachmentError')<{
  readonly reason: AttachmentRejection | 'AttachmentStoreUnavailable' | 'AttachmentMissing'
}> {}

const unavailable = () => new AttachmentError({ reason: 'AttachmentStoreUnavailable' })
const missing = () => new AttachmentError({ reason: 'AttachmentMissing' })

export type ReadAttachment = (
  attachment: InputAttachment,
) => Effect.Effect<Uint8Array, AttachmentError>

export class AttachmentStore extends Context.Service<
  AttachmentStore,
  {
    readonly upload: (input: AttachmentUpload) => Effect.Effect<InputAttachment, AttachmentError>
    readonly saveCellImage: (
      input: AttachmentUpload,
    ) => Effect.Effect<InputAttachment, AttachmentError>
    readonly find: (id: AttachmentId) => Effect.Effect<InputAttachment, AttachmentError>
    readonly read: ReadAttachment
  }
>()('@harness/agent-loop/AttachmentStore') {
  static readonly sqlite = (filename: string) => storeLayer(filename)
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

const sharedWritable = 0o022
const sticky = 0o1000

const assertProtectedAncestors = async (path: string) => {
  const { root } = parse(path)
  const uid = process.getuid?.()

  for (let ancestor = dirname(path); ; ancestor = dirname(ancestor)) {
    const info = await lstat(ancestor)

    if (
      !info.isDirectory() ||
      (uid !== undefined && info.uid !== uid && info.uid !== 0) ||
      ((info.mode & sharedWritable) !== 0 && (info.mode & sticky) === 0)
    ) {
      throw unavailable()
    }

    if (ancestor === root) {
      return
    }
  }
}

const ownedDirectory = (
  path: string,
  adjust: (directory: FileHandle, mode: number) => Promise<void>,
) =>
  Effect.tryPromise({
    try: async () => {
      await assertProtectedAncestors(path)

      const directory = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
      )

      try {
        const { mode, uid } = await directory.stat()

        if (process.getuid && uid !== process.getuid()) {
          throw unavailable()
        }

        await adjust(directory, mode)
      } finally {
        await directory.close()
      }
    },
    catch: (cause) =>
      cause instanceof Error && 'code' in cause && cause.code === 'ENOENT'
        ? missing()
        : unavailable(),
  })

const privateDirectory = (path: string) =>
  ownedDirectory(path, async (directory, mode) => {
    if ((mode & 0o777) !== 0o700) {
      await directory.chmod(0o700)
    }
  })

const verifiedBytes = (path: string, size: number, digest: string) =>
  Effect.tryPromise({
    try: async () => {
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )

      try {
        const info = await file.stat()

        if (!info.isFile() || info.size !== size) {
          throw missing()
        }

        const data = new Uint8Array(size + 1)
        let offset = 0

        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset, null)

          if (bytesRead === 0) {
            break
          }

          offset += bytesRead
        }

        const bytes = data.subarray(0, offset)

        if (offset !== size || sha256(bytes) !== digest) {
          throw missing()
        }

        return bytes
      } finally {
        await file.close()
      }
    },
    catch: missing,
  })

const attachmentDirectory = (filename: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(filename)).pipe(
    Effect.map((database) => join(dirname(database), `${basename(database)}.attachments`)),
  )

export const readSavedAttachment = (filename: string, { sha256: hash, size }: InputAttachment) =>
  attachmentDirectory(filename).pipe(
    Effect.mapError(unavailable),
    Effect.tap((directory) => ownedDirectory(directory, async () => undefined)),
    Effect.flatMap((directory) => verifiedBytes(join(directory, hash), size, hash)),
  )

const storeLayer = (filename: string) =>
  Layer.effect(
    AttachmentStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const sql = yield* SqlClient.SqlClient
      const directory = yield* attachmentDirectory(filename)

      if ((yield* Effect.tryPromise(() => lstat(directory)).pipe(Effect.option))._tag === 'Some') {
        yield* privateDirectory(directory)

        const cutoff = (yield* Clock.currentTimeMillis) - 60 * 60 * 1000

        for (const entry of yield* fs.readDirectory(directory)) {
          if (!entry.startsWith('.upload-')) {
            continue
          }

          const path = join(directory, entry)
          const info = yield* Effect.tryPromise(() => lstat(path)).pipe(Effect.option)

          if (Option.exists(info, (stat) => stat.isDirectory() && stat.mtimeMs < cutoff)) {
            yield* fs.remove(path, { recursive: true, force: true })
          }
        }
      }

      const columns = sql<{ name: string }>`PRAGMA table_info(attachment_uploads)`

      const createTable = sql`
        CREATE TABLE attachment_uploads (
          id TEXT PRIMARY KEY NOT NULL,
          sha256 TEXT NOT NULL,
          name TEXT NOT NULL,
          media_type TEXT NOT NULL,
          size INTEGER NOT NULL
        ) WITHOUT ROWID
      `

      const initializeUploads = yield* Effect.cachedWithTTL(
        Effect.gen(function* () {
          if ((yield* columns).some(({ name }) => name === 'id')) {
            return
          }

          yield* sql.withTransaction(
            Effect.gen(function* () {
              const current = yield* columns

              if (current.some(({ name }) => name === 'id')) {
                return
              }

              if (current.length === 0) {
                yield* createTable

                return
              }

              yield* sql`ALTER TABLE attachment_uploads RENAME TO attachment_uploads_legacy`

              yield* createTable

              yield* sql`
              INSERT INTO attachment_uploads (id, sha256, name, media_type, size)
              SELECT sha256, sha256, name, media_type, size FROM attachment_uploads_legacy
            `

              yield* sql`DROP TABLE attachment_uploads_legacy`
            }),
          )
        }).pipe(Effect.mapError(unavailable)),
        (exit) => (exit._tag === 'Success' ? Duration.infinity : 0),
      )

      const select = SqlSchema.findOneOption({
        Request: AttachmentId,
        Result: InputAttachment,
        execute: (id) => sql`
          SELECT id, name, media_type AS mediaType, size, sha256
          FROM attachment_uploads WHERE id = ${id}
        `,
      })

      const find = (id: AttachmentId) =>
        initializeUploads.pipe(
          Effect.andThen(select(id).pipe(Effect.mapError(unavailable))),
          Effect.flatMap((value) =>
            Option.isSome(value)
              ? Effect.succeed(value.value)
              : new AttachmentError({ reason: 'UnknownAttachment' }),
          ),
        )

      const publish = (hash: string, bytes: Uint8Array) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

          yield* privateDirectory(directory)

          const path = join(directory, hash)
          const existing = yield* verifiedBytes(path, bytes.length, hash).pipe(Effect.option)

          if (Option.isSome(existing)) {
            return
          }

          const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: '.upload-' })
          const temporary = join(staging, hash)

          yield* fs.open(temporary, { flag: 'wx', mode: 0o600 }).pipe(
            Effect.flatMap((file) => file.writeAll(bytes).pipe(Effect.andThen(file.sync))),
            Effect.scoped,
          )

          yield* fs.rename(temporary, path)
        }).pipe(Effect.scoped, Effect.mapError(unavailable))

      const save = Effect.fnUntraced(function* (
        origin: 'Input' | 'Cell',
        { name, mediaType: declared, bytes }: AttachmentUpload,
      ) {
        if (bytes.length > attachmentSizeLimit) {
          return yield* new AttachmentError({ reason: 'AttachmentTooLarge' })
        }

        const mediaType = detectImageMediaType(bytes)

        if (mediaType === undefined || (declared !== '' && declared !== mediaType)) {
          return yield* new AttachmentError({ reason: 'InvalidAttachmentType' })
        }

        const hash = sha256(bytes)

        const identity = origin === 'Input' ? [name, hash] : [origin, name, hash]

        const id = AttachmentId.make(
          new Bun.CryptoHasher('sha256').update(JSON.stringify(identity)).digest('hex'),
        )

        yield* publish(hash, bytes)

        return { id, sha256: hash, name, mediaType, size: bytes.length }
      })

      const upload = Effect.fnUntraced(function* (input: AttachmentUpload) {
        const image = yield* save('Input', input)

        yield* initializeUploads

        yield* sql`
          INSERT INTO attachment_uploads (id, sha256, name, media_type, size)
          VALUES (${image.id}, ${image.sha256}, ${image.name}, ${image.mediaType}, ${image.size})
          ON CONFLICT (id) DO NOTHING
        `.pipe(Effect.mapError(unavailable))

        return image
      })

      const read: ReadAttachment = ({ sha256: hash, size }) =>
        verifiedBytes(join(directory, hash), size, hash)

      return AttachmentStore.of({
        upload,
        saveCellImage: (input) => save('Cell', input),
        find,
        read,
      })
    }),
  ).pipe(
    Layer.provide(threadDatabaseWriter(filename)),
    Layer.catch(() =>
      Layer.succeed(AttachmentStore, {
        upload: () => unavailable(),
        saveCellImage: () => unavailable(),
        find: () => unavailable(),
        read: () => unavailable(),
      }),
    ),
  )
