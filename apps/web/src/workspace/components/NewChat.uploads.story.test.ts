import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { noModelPreferences } from '../../settings/model-preferences.ts'
import { DraftImage, ImageKey } from '../attachment-draft.ts'
import { blankNewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { UploadImage } from './Composer.ts'
import { CreateThread, NewChatEvents, NewChatNoDeps } from './NewChat.ts'

test('restoring New chat resumes only the unfinished image and sends both attachment IDs in order', () => {
  const first = DraftImage.Uploaded({
    key: ImageKey.make('first'),
    file: new File(['first'], imageAttachment.name, { type: 'image/png' }),
    attachment: imageAttachment,
  })

  const second = {
    key: ImageKey.make('second'),
    file: new File(['second'], 'second.png', { type: 'image/png' }),
  }

  const attachment = {
    ...imageAttachment,
    id: AttachmentId.make('b'.repeat(64)),
    name: second.file.name,
  }

  const draft = { ...blankNewChatDraft, project: '/fixture' }

  const story = Story.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: noModelPreferences,
    draft: { ...draft, images: [first, DraftImage.Uploading(second)] },
  })
    .loaded('newChat', {
      quotas: {},
      host: 'fixture',
      projects: [{ name: 'fixture', path: '/fixture' }],
      models: [],
      accounts: [],
      model: 'sol',
      thinking: 'low',
      speed: 'standard',
    })
    .loaded('checkout', { project: '/fixture', current: null, branches: [], worktrees: [] })

  story.expectExact(UploadImage)

  expect(story.pending[0]?.command.args).toHaveProperty('file.name', 'second.png')

  story
    .keepPending(UploadImage)
    .send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('blocked') }))
    .expectExact(UploadImage)
    .resolve(UploadImage, attachment)
    .emitted(
      NewChatEvents.ChangedDraft({
        draft: { ...draft, images: [first, DraftImage.Uploaded({ ...second, attachment })] },
      }),
    )
    .send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('send') }))
    .expectExact(CreateThread)

  expect(story.pending[0]?.command.args).toMatchObject({
    inputId: 'send',
    attachmentIds: [imageAttachment.id, attachment.id],
  })
})
