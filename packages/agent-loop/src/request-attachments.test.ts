import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { Option } from 'effect'

import { imageAttachment } from './attachment.fixture.ts'
import { projectRequestInput } from './request-attachments.ts'

test('sends only the omission note for an image without text that the request withholds', () => {
  const context = projectRequestInput(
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

test('adds one note per worker thread ID after the text and before the omission notes', () => {
  const text = 'Ask @Quote reopen test for the failing case and tell @Quote reopen test to rerun'

  const context = projectRequestInput(
    {
      summary: Option.none(),
      held: [],
      tail: [
        {
          _tag: 'Message',
          sequence: 1,
          runId: RunId.make('run'),
          message: {
            _tag: 'UserMessage',
            text,
            attachments: [imageAttachment],
            mentions: [
              { start: 4, end: 22, target: { _tag: 'Worker', thread: ThreadId.make('worker-1') } },
              { start: 53, end: 71, target: { _tag: 'Worker', thread: ThreadId.make('worker-1') } },
            ],
          },
        },
      ],
    },
    { imageInput: false },
    0,
  )

  expect(context.tail).toMatchObject([
    {
      message: {
        text: [
          text,
          '["@Quote reopen test" is your worker worker-1. Call message_worker with this ID to reach it.]',
          '[Image not sent: "calibration.png" (model does not accept images).]',
        ].join('\n\n'),
      },
    },
  ])
})

test('adds a note that names the stored skill path after the text', () => {
  const text = 'Run /testing on the reopen path'
  const path = '/work/quote"]\n/.agents/skills/testing/SKILL.md'

  const context = projectRequestInput(
    {
      summary: Option.none(),
      held: [],
      tail: [
        {
          _tag: 'Message',
          sequence: 1,
          runId: RunId.make('run'),
          message: {
            _tag: 'UserMessage',
            text,
            attachments: [],
            mentions: [
              {
                start: 4,
                end: 12,
                target: { _tag: 'Skill', name: 'testing', source: 'Project', path },
              },
            ],
          },
        },
      ],
    },
    { imageInput: false },
    0,
  )

  expect(context.tail).toMatchObject([
    {
      message: {
        text: `${text}\n\n["/testing" is the skill at "/work/quote\\"]\\n/.agents/skills/testing/SKILL.md". Read that file and follow it.]`,
      },
    },
  ])
})
