import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { AttachmentStore } from './attachment-store.ts'
import { imageAttachment, imageUpload } from './attachment.fixture.ts'
import { ThreadStore } from './thread-store.ts'
import {
  requiredDatabase,
  withCatalog,
  withServerStore,
} from './workspace-change-journal.fixture.ts'

const currentCursor = Effect.fnUntraced(function* (filename: string) {
  const database = yield* requiredDatabase(filename)
  const changes = yield* database.workspaceChanges()

  return changes?.cursor ?? (yield* Effect.die('Missing workspace cursor'))
})

const reopen = (filename: string) => withServerStore(filename, currentCursor(filename))

const upload = (filename: string) =>
  Effect.flatMap(AttachmentStore, (store) => store.upload(imageUpload)).pipe(
    Effect.provide(AttachmentStore.sqlite(filename)),
    Effect.provide(BunFileSystem.layer),
  )

const acceptSchema = `UPDATE workspace_change_cursor
  SET schema_cookie = (SELECT schema_version FROM pragma_schema_version)`

const savedWithoutUploads = Effect.fnUntraced(function* (filename: string, change: string) {
  yield* reopen(filename)

  using saved = new Database(filename)

  saved.exec(`DROP TABLE IF EXISTS attachment_uploads; ${change}`)
})

const named = (filename: string) => {
  using db = new Database(filename, { readonly: true })

  return db
    .query(
      "SELECT type, name FROM sqlite_schema WHERE lower(name) = 'attachment_uploads' ORDER BY type",
    )
    .values()
}

test.each([
  ['nothing else', '', []],
  [
    'a trigger',
    'CREATE TRIGGER attachment_uploads AFTER INSERT ON unrelated BEGIN SELECT 1; END;',
    [['trigger', 'attachment_uploads']],
  ],
])(
  'a saved database where %s has the upload table name gets the table once and keeps its cursor through the first upload',
  (_, change, others) =>
    withCatalog((filename) =>
      Effect.gen(function* () {
        yield* savedWithoutUploads(filename, `${change} ${acceptSchema}`)

        const upgraded = yield* reopen(filename)

        expect(named(filename)).toEqual([['table', 'attachment_uploads'], ...others])

        yield* withServerStore(
          filename,
          Effect.gen(function* () {
            const database = yield* requiredDatabase(filename)

            expect(yield* upload(filename)).toEqual(imageAttachment)

            expect(yield* database.workspaceChanges(upgraded)).toEqual({
              cursor: upgraded,
              changes: [],
            })
          }),
        )
      }),
    ),
)

test.each([
  ['index', 'CREATE INDEX Attachment_Uploads ON threads (title)'],
  ['view', 'CREATE VIEW Attachment_Uploads AS SELECT 1 AS unrelated'],
])(
  'an unrelated %s with the upload table name only refuses uploads and survives the journal repair',
  (type, change) =>
    withCatalog((filename) =>
      Effect.gen(function* () {
        yield* savedWithoutUploads(filename, change)

        const id = ThreadId.make('text')

        const repaired = yield* withServerStore(
          filename,
          Effect.gen(function* () {
            const store = yield* ThreadStore

            yield* store.append(id, {
              _tag: 'InputQueued',
              inputId: InputId.make('typed'),
              text: 'Continue.',
              delivery: 'FollowUp',
              attachments: [],
              mentions: [],
            })

            expect(yield* Effect.flip(upload(filename))).toMatchObject({
              reason: 'AttachmentStoreUnavailable',
            })

            expect(yield* store.read(id)).toMatchObject([{ text: 'Continue.' }])

            return yield* currentCursor(filename)
          }),
        )

        expect(yield* reopen(filename)).toEqual(repaired)
        expect(named(filename)).toEqual([[type, 'Attachment_Uploads']])
      }),
    ),
)
