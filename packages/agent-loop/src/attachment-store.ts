import { basename, dirname, join } from 'node:path'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import {
  AttachmentId,
  attachmentSizeLimit,
  InputAttachment,
} from '@harness/contracts/input-attachment'
import type {
  AttachmentRejection,
  AttachmentUpload,
  ImageMediaType,
} from '@harness/contracts/input-attachment'
import { Context, Data, Effect, FileSystem, Layer, Option } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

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
    readonly find: (id: AttachmentId) => Effect.Effect<InputAttachment, AttachmentError>
    readonly read: ReadAttachment
  }
>()('@harness/agent-loop/AttachmentStore') {
  static readonly sqlite = (filename: string) => storeLayer(filename)
}

const signature = (bytes: Uint8Array, prefix: ReadonlyArray<number>, offset = 0) =>
  prefix.every((byte, index) => bytes[offset + index] === byte)

export const detectImageMediaType = (bytes: Uint8Array): ImageMediaType | undefined => {
  if (signature(bytes, [137, 80, 78, 71, 13, 10, 26, 10])) {
    return 'image/png'
  }

  if (signature(bytes, [255, 216, 255])) {
    return 'image/jpeg'
  }

  if (
    signature(bytes, [71, 73, 70, 56]) &&
    signature(bytes, [97], 5) &&
    (bytes[4] === 55 || bytes[4] === 57)
  ) {
    return 'image/gif'
  }

  if (signature(bytes, [82, 73, 70, 70]) && signature(bytes, [87, 69, 66, 80], 8)) {
    return 'image/webp'
  }

  return undefined
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

const storeLayer = (filename: string) =>
  Layer.effect(
    AttachmentStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const sql = yield* SqlClient.SqlClient
      const database = yield* fs.realPath(filename)
      const directory = join(dirname(database), `${basename(database)}.attachments`)

      const table = sql`SELECT name FROM sqlite_schema WHERE name = 'attachment_uploads' AND type = 'table'`

      if ((yield* table).length === 0) {
        yield* sql.withTransaction(sql`
          CREATE TABLE IF NOT EXISTS attachment_uploads (
            sha256 TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            media_type TEXT NOT NULL,
            size INTEGER NOT NULL
          ) WITHOUT ROWID
        `)
      }

      const select = SqlSchema.findOneOption({
        Request: AttachmentId,
        Result: InputAttachment,
        execute: (id) => sql`
          SELECT sha256 AS id, name, media_type AS mediaType, size, sha256
          FROM attachment_uploads WHERE sha256 = ${id}
        `,
      })

      const find = (id: AttachmentId) =>
        select(id).pipe(
          Effect.mapError(unavailable),
          Effect.flatMap((value) =>
            Option.isSome(value)
              ? Effect.succeed(value.value)
              : new AttachmentError({ reason: 'UnknownAttachment' }),
          ),
        )

      const publish = (id: AttachmentId, bytes: Uint8Array) =>
        Effect.gen(function* () {
          const path = join(directory, id)

          if (yield* fs.exists(path)) {
            return
          }

          yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

          const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: '.upload-' })
          const temporary = join(staging, id)

          yield* fs.open(temporary, { flag: 'wx', mode: 0o600 }).pipe(
            Effect.flatMap((file) => file.writeAll(bytes).pipe(Effect.andThen(file.sync))),
            Effect.scoped,
          )

          yield* fs.rename(temporary, path)
        }).pipe(Effect.scoped, Effect.mapError(unavailable))

      const upload = Effect.fnUntraced(function* ({
        name,
        mediaType: declared,
        bytes,
      }: AttachmentUpload) {
        if (bytes.length > attachmentSizeLimit) {
          return yield* new AttachmentError({ reason: 'AttachmentTooLarge' })
        }

        const mediaType = detectImageMediaType(bytes)

        if (mediaType === undefined || mediaType !== declared) {
          return yield* new AttachmentError({ reason: 'InvalidAttachmentType' })
        }

        const hash = sha256(bytes)
        const id = AttachmentId.make(hash)

        yield* publish(id, bytes)

        yield* sql`
          INSERT INTO attachment_uploads (sha256, name, media_type, size)
          VALUES (${hash}, ${name}, ${mediaType}, ${bytes.length})
          ON CONFLICT (sha256) DO NOTHING
        `.pipe(Effect.mapError(unavailable))

        return yield* find(id)
      })

      const read: ReadAttachment = (attachment) =>
        fs.readFile(join(directory, attachment.sha256)).pipe(
          Effect.mapError(missing),
          Effect.filterOrFail(
            (bytes) => bytes.length === attachment.size && sha256(bytes) === attachment.sha256,
            missing,
          ),
        )

      return AttachmentStore.of({ upload, find, read })
    }),
  ).pipe(
    Layer.provide(SqliteClient.layer({ filename })),
    Layer.catch(() => Layer.effect(AttachmentStore, unavailable())),
  )
