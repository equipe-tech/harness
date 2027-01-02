import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { GetThreadFile } from '../../queries/GetThreadFile.ts'
import { filePreview } from '../message-file-preview.ts'
import { SentFilesNoDeps } from './SentFiles.ts'

const thread = ThreadId.make('thread-files')

const log = {
  id: AttachmentId.make('a'.repeat(64)),
  name: 'capture.log',
  mediaType: 'text/plain',
  size: 1536,
  sha256: 'b'.repeat(64),
  path: '/store/capture.log',
}

const open = HtmlLocator.role('button', { name: 'Open capture.log' })

test('shows a sent file with its size, and opens it after a failed read is retried', async () => {
  const attempts: Array<number> = []

  const files = SentFilesNoDeps.pipe(
    Component.provide(
      GetThreadFile.toLayer(
        Effect.succeed(({ attempt }) => {
          attempts.push(attempt)

          return attempts.length === 1
            ? Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
            : Effect.succeed(
                filePreview(log.name, log.mediaType, new TextEncoder().encode('12:01 progress 0%')),
              )
        }),
      ),
    ),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(files, { thread, files: [log] })

    yield* play.expect(Locator.inside(open, Locator.text('1.5 KB'))).toHaveCount(1)

    expect(attempts).toEqual([])

    yield* play.click(open)

    const retry = HtmlLocator.role('button', { name: 'Try again' })

    yield* play.expect(retry).toHaveCount(1)

    yield* play.click(retry)

    yield* play.expect(Locator.text('12:01 progress 0%')).toHaveCount(1)

    yield* play.click(HtmlLocator.role('button', { name: 'Close preview' }))

    yield* play.expect(HtmlLocator.role('dialog', { name: log.name })).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(attempts).toEqual([0, 1])
})
