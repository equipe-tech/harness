import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { Effect } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../../../packages/agent-loop/src/attachment.fixture.ts'
import { DraftImage, ImageKey } from '../attachment-draft.ts'
import { NewChatEvents } from '../new-chat-definition.ts'
import { blankNewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { ChipEditor } from './ChipEditor.ts'
import { fixtureCheckout, fixtureChoices, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'
import { UploadImage } from './UploadImage.ts'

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
    ...newChatProps,
    draft: { ...draft, images: [first, DraftImage.Uploading(second)] },
  })
    .loaded('newChat', { ...fixtureChoices, models: [] })
    .loaded('checkout', fixtureCheckout)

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

test('New chat accepts image drops over its header', () => {
  Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(NewChatNoDeps, newChatProps, {
          slots: (h) => ({ header: h.h1.children('New chat') }),
        })

        const title = HtmlLocator.role('heading', { name: 'New chat' })

        scene
          .loaded('newChat', {
            ...fixtureChoices,
            models: fixtureChoices.models.map((model) => ({ ...model, imageInput: true })),
          })
          .loaded('checkout', fixtureCheckout)
          .expectMount(
            ChipEditor({
              value: { text: '', mentions: [] },
              readOnly: false,
              acceptsImages: true,
              autofocus: true,
            }),
          )
          .fire(title, 'dragenter')
          .expect(Locator.text('Drop images to attach'))
          .toExist()
          .drop(title, { files: [new File(['image'], 'header.png', { type: 'image/png' })] })
          .expect(Locator.text('Drop images to attach'))
          .toBeAbsent()
      }),
    ),
  )
})
