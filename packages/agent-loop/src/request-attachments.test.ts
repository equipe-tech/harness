import { expect, test } from 'bun:test'

import { RunId } from '@harness/contracts/ids'
import { Option } from 'effect'

import { imageAttachment } from './attachment.fixture.ts'
import { projectRequestAttachments } from './request-attachments.ts'

test('sends only the omission note for an image without text that the request withholds', () => {
  const context = projectRequestAttachments(
    {
      summary: Option.none(),
      held: [],
      tail: [
        {
          _tag: 'Message',
          sequence: 1,
          runId: RunId.make('run'),
          message: { _tag: 'UserMessage', text: '', attachments: [imageAttachment], mentions: [] },
        },
      ],
    },
    { imageInput: false },
    0,
  )

  expect(context.tail).toMatchObject([
    {
      message: {
        attachments: [],
        text: '[Image not sent: "calibration.png" (model does not accept images).]',
      },
    },
  ])
})
