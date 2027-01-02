import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join, parse } from 'node:path'

import {
  AttachmentId,
  attachmentSizeLimit,
  fileSizeLimit,
  FileAttachment,
  ImageAttachment,
  storedMediaType,
} from '@harness/contracts/input-attachment'
import type {
  AttachmentRejection,
  AttachmentUpload,
  InputAttachment,
} from '@harness/contracts/input-attachment'
import { Clock, Context, Data, Duration, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { attachmentFileName } from './attachment-paths.ts'
import { pdfPages } from './pdf-pages.ts'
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
    ) => Effect.Effect<ImageAttachment, AttachmentError>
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

const { id, name, mediaType, size, sha256: digest } = FileAttachment.fields

const SavedFile = Schema.Struct({ id, name, mediaType, size, sha256: digest })

const SavedAttachment = Schema.Union([ImageAttachment, SavedFile])

type SavedAttachment = typeof SavedAttachment.Type

const isImage = Schema.is(ImageAttachment)
const isImageType = Schema.is(ImageAttachment.fields.mediaType)

const attachmentDirectory = (filename: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(filename)).pipe(
    Effect.map((database) => join(dirname(database), `${basename(database)}.attachments`)),
  )

export const readSavedAttachment = (filename: string, attachment: InputAttachment) =>
  attachmentDirectory(filename).pipe(
    Effect.mapError(unavailable),
    Effect.tap((directory) => ownedDirectory(directory, async () => undefined)),
    Effect.flatMap((directory) => storedBytes(directory, attachment)),
  )

const storedBytes = (directory: string, attachment: SavedAttachment) =>
  verifiedBytes(join(directory, attachmentFileName(attachment)), attachment.size, attachment.sha256)

const stagingLifetime = Duration.hours(1)

const sweepStaging = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, directory: string) {
  const cutoff = (yield* Clock.currentTimeMillis) - Duration.toMillis(stagingLifetime)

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
})

const storeLayer = (filename: string) =>
  Layer.effect(
    AttachmentStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const sql = yield* SqlClient.SqlClient
      const directory = yield* attachmentDirectory(filename)

      const sweep = yield* Effect.cachedWithTTL(sweepStaging(fs, directory), (exit) =>
        exit._tag === 'Success' ? stagingLifetime : 0,
      )

      if ((yield* Effect.tryPromise(() => lstat(directory)).pipe(Effect.option))._tag === 'Some') {
        yield* privateDirectory(directory)

        yield* sweep
      }

      const initializeUploads = yield* Effect.cachedWithTTL(
        sql`
          CREATE TABLE IF NOT EXISTS attachment_uploads (
            id TEXT PRIMARY KEY NOT NULL,
            sha256 TEXT NOT NULL,
            name TEXT NOT NULL,
            media_type TEXT NOT NULL,
            size INTEGER NOT NULL
          ) WITHOUT ROWID
        `.pipe(Effect.mapError(unavailable)),
        (exit) => (exit._tag === 'Success' ? Duration.infinity : 0),
      )

      const select = SqlSchema.findOneOption({
        Request: AttachmentId,
        Result: SavedAttachment,
        execute: (id) => sql`
          SELECT id, name, media_type AS mediaType, size, sha256
          FROM attachment_uploads WHERE id = ${id}
        `,
      })

      const located = Effect.fnUntraced(function* (attachment: SavedAttachment) {
        if (isImage(attachment)) {
          return attachment
        }

        const pages =
          attachment.mediaType === 'application/pdf'
            ? pdfPages(yield* storedBytes(directory, attachment))
            : undefined

        return {
          ...attachment,
          path: join(directory, attachmentFileName(attachment)),
          ...(pages !== undefined && { pages }),
        }
      })

      const find = (id: AttachmentId) =>
        initializeUploads.pipe(
          Effect.andThen(select(id).pipe(Effect.mapError(unavailable))),
          Effect.flatMap((value) =>
            Option.isSome(value)
              ? located(value.value)
              : new AttachmentError({ reason: 'UnknownAttachment' }),
          ),
        )

      const publish = (file: SavedAttachment, bytes: Uint8Array) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

          yield* privateDirectory(directory)

          yield* sweep

          const path = join(directory, attachmentFileName(file))
          const existing = yield* storedBytes(directory, file).pipe(Effect.option)

          if (Option.isSome(existing)) {
            return
          }

          const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: '.upload-' })
          const temporary = join(staging, file.sha256)
          const mode = isImage(file) ? 0o600 : 0o400

          yield* fs.open(temporary, { flag: 'wx', mode }).pipe(
            Effect.flatMap((file) => file.writeAll(bytes).pipe(Effect.andThen(file.sync))),
            Effect.scoped,
          )

          yield* fs.rename(temporary, path)
        }).pipe(Effect.scoped, Effect.mapError(unavailable))

      const save = Effect.fnUntraced(function* (
        origin: 'Input' | 'Cell',
        { name, mediaType: declared, bytes }: AttachmentUpload,
      ) {
        const mediaType = storedMediaType(declared, bytes)

        const image = mediaType === undefined || isImageType(mediaType)

        if (bytes.length > (image ? attachmentSizeLimit : fileSizeLimit)) {
          return yield* new AttachmentError({ reason: 'AttachmentTooLarge' })
        }

        if (mediaType === undefined || bytes.length === 0) {
          return yield* new AttachmentError({ reason: 'InvalidAttachmentType' })
        }

        const hash = sha256(bytes)
        const identity = image ? [name, hash] : ['File', name, mediaType, hash]
        const scope = origin === 'Input' ? identity : [origin, ...identity]
        const id = AttachmentId.make(sha256(Buffer.from(JSON.stringify(scope))))
        const fields = { id, sha256: hash, name, size: bytes.length }
        const saved = image ? { ...fields, mediaType } : { ...fields, mediaType }

        yield* publish(saved, bytes)

        return saved
      })

      const saveCellImage = Effect.fnUntraced(function* (input: AttachmentUpload) {
        const saved = yield* save('Cell', input)

        return isImage(saved)
          ? saved
          : yield* new AttachmentError({ reason: 'InvalidAttachmentType' })
      })

      const upload = Effect.fnUntraced(function* (input: AttachmentUpload) {
        const saved = yield* save('Input', input)

        yield* initializeUploads

        yield* sql`
          INSERT INTO attachment_uploads (id, sha256, name, media_type, size)
          VALUES (${saved.id}, ${saved.sha256}, ${saved.name}, ${saved.mediaType}, ${saved.size})
          ON CONFLICT (id) DO NOTHING
        `.pipe(Effect.mapError(unavailable))

        return yield* located(saved)
      })

      const read: ReadAttachment = (attachment) => storedBytes(directory, attachment)

      return AttachmentStore.of({
        upload,
        saveCellImage,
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
