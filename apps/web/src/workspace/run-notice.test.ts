import { expect, test } from 'bun:test'

import { threadInputLength } from '@harness/contracts/workspace-rpc'

import { DraftImage, ImageKey } from './attachment-draft.ts'
import { runNotice } from './run-notice.ts'

const image = (key: string) =>
  DraftImage.Uploading({
    key: ImageKey.make(key),
    file: new File(['png'], `${key}.png`, { type: 'image/png' }),
  })

test('keeps the attachment limit beside the text limit when both apply', () => {
  expect(
    runNotice(
      { status: 'Idle' },
      {
        message: { text: 'a'.repeat(threadInputLength), mentions: [] },
        error: null,
        uploadErrors: [],
        images: ['a', 'b', 'c', 'd'].map(image),
      },
      { runId: null, error: null },
    ),
  ).toBe(
    'Remove an attachment before adding more images. Messages are limited to 10,000 characters. Text beyond that is not added.',
  )
})
