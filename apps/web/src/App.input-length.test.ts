import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { HtmlLocator } from 'effect/ui/html/testing'

import { blankEditor, threadDetail, threadScene, workspaceOf } from './app-scene.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'

const id = ThreadId.make('thread-length')

const failed = threadDetail({
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Length',
  provider: 'Codex',
  status: 'Failed',
  lastActivityAt: null,
})

const scene = threadScene(workspaceOf(failed))

const filled = (length: number) => ({
  _tag: 'Edited' as const,
  message: { text: 'a'.repeat(length), mentions: [] },
  caret: { start: length, end: length },
})

const notice = HtmlLocator.role('alert')

test('warns in the thread composer at the 10,000 character limit after the run failure', () => {
  scene(failed)
    .expectMount(blankEditor)
    .expect(notice)
    .toBeAbsent()
    .mounted(ChipEditor, filled(10_000))
    .expect(notice)
    .toHaveText('Messages are limited to 10,000 characters. Text beyond that is not added.')
    .mounted(ChipEditor, filled(9999))
    .expect(notice)
    .toBeAbsent()
})

test('shows file rejections even when the dropped batch leaves the message unchanged', () => {
  const before = filled(9999)

  scene({ ...failed, imageInput: true })
    .mounted(ChipEditor, before)
    .mounted(ChipEditor, {
      ...before,
      rejected: ['InvalidAttachmentType', 'ImageNameTooLong'],
    })
    .expect(notice)
    .toHaveText(
      'A file could not be attached. Images must be PNG, JPEG, GIF, or WebP. An image name did not fit. Shorten the message or use the attachment picker.',
    )
})
