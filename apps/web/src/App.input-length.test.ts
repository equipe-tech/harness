import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'

import { threadScene } from './app-scene.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { emptyMessage } from './workspace/message-draft.ts'

const id = ThreadId.make('thread-length')

const failed: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Length',
  provider: 'Codex',
  status: 'Failed',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const workspace: Workspace = {
  threads: [
    {
      id,
      project: failed.project,
      projectName: failed.projectName,
      title: failed.title,
      provider: failed.provider,
      status: failed.status,
      lastActivityAt: failed.lastActivityAt,
    },
  ],
  preview: false,
}

const filled = (length: number): FieldChange => ({
  _tag: 'Edited',
  message: { text: 'a'.repeat(length), mentions: [] },
  caret: { start: length, end: length },
})

const notice = HtmlLocator.role('alert')

test('warns in the thread composer at the 10,000 character limit after the run failure', () => {
  threadScene(workspace)(failed)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .expect(notice)
    .toHaveText('The run stopped before it finished.')
    .mounted(ChipEditor, filled(10_000))
    .expect(notice)
    .toHaveText(
      'The run stopped before it finished. Messages are limited to 10,000 characters. Text beyond that is not added.',
    )
    .mounted(ChipEditor, filled(9999))
    .expect(notice)
    .toHaveText('The run stopped before it finished.')
})
