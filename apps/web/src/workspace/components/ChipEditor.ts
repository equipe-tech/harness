import { Effect, Queue, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { ImageKey, pickedImages } from '../attachment-draft.ts'
import type { ChipNodes } from '../chip-field-surface.ts'
import { attachChipField } from '../chip-field.ts'
import { ChipTarget, MessageDraft, sameMessage } from '../message-draft.ts'
import { mentionChipClass, mentionThumbnailClass } from './MentionChip.ts'

const ShownMessage = Schema.declare(Schema.is(MessageDraft), {
  toEquivalence: () => sameMessage,
})

const imageChips = (document: Document): ChipNodes<ChipTarget> => ({
  make: (target, label) => {
    const chip = document.createElement('span')
    const thumbnail = document.createElement('span')
    const image = document.createElement('img')
    const name = document.createElement('span')

    chip.className = mentionChipClass

    thumbnail.className = mentionThumbnailClass

    thumbnail.setAttribute('aria-hidden', 'true')

    image.alt = ''
    image.src = URL.createObjectURL(target.file)

    name.textContent = label

    thumbnail.append(image)

    chip.append(thumbnail, name)

    return chip
  },
  release: (chip) => {
    for (const image of chip.querySelectorAll('img')) {
      URL.revokeObjectURL(image.src)
    }
  },
})

const fileChips = (files: ReadonlyArray<File>) =>
  pickedImages(files).map((image) => ({ label: image.file.name, target: ChipTarget.Image(image) }))

export const ChipEditor = Mount.makeStream(
  'ChipEditor',
  { args: { value: ShownMessage, readOnly: Schema.Boolean, acceptsImages: Schema.Boolean } },
  (node: HTMLElement, { value, readOnly, acceptsImages }, changes) =>
    typeof MutationObserver === 'undefined'
      ? Stream.never
      : Stream.callback<MessageDraft>((queue) =>
          Effect.gen(function* () {
            const field = yield* Effect.acquireRelease(
              Effect.sync(() =>
                attachChipField(
                  node,
                  value,
                  { readOnly, acceptsFiles: acceptsImages },
                  {
                    same: sameMessage,
                    chips: imageChips(node.ownerDocument),
                    fileChips,
                    renewed: ({ file }) =>
                      ChipTarget.Image({ key: ImageKey.make(crypto.randomUUID()), file }),
                    changed: (message) => Queue.offerUnsafe(queue, message),
                  },
                ),
              ),
              (attached) => Effect.sync(attached.detach),
            )

            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() =>
                field.receive(next.value, {
                  readOnly: next.readOnly,
                  acceptsFiles: next.acceptsImages,
                }),
              ),
            ).pipe(Effect.forkScoped)
          }),
        ),
)

type Drop<M> = { readonly draggedIn: M; readonly draggedOut: M }

type Field<M> = {
  readonly message: MessageDraft
  readonly placeholder: string
  readonly readOnly: boolean
  readonly edit: ((message: MessageDraft) => M) | undefined
  readonly submit: (() => M) | undefined
  readonly drop: Drop<M> | undefined
}

export const chipEditor = <M>(h: Html.H<M>, field: Field<M>) => {
  const editor = h.div
    .class('message-field')
    .attrs({
      role: 'textbox',
      contenteditable: 'true',
      spellcheck: 'true',
      'aria-multiline': 'true',
      'aria-label': 'Message draft',
      'aria-placeholder': field.placeholder || undefined,
      'aria-readonly': field.readOnly ? 'true' : undefined,
    })
    .on(
      'keydown',
      ({ key, shift, composing }) =>
        key === 'Enter' && !shift && !composing ? field.submit?.() : undefined,
      { preventDefault: true },
    )
    .onMount(
      ChipEditor({
        value: field.message,
        readOnly: field.readOnly,
        acceptsImages: field.drop !== undefined,
      }).pipe(Mount.map((message) => field.edit?.(message) ?? Component.noop)),
    )

  const { drop } = field

  return drop === undefined
    ? editor
    : editor
        .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
        .on('drop', () => drop.draggedOut)
        .on('dragenter', () => drop.draggedIn)
        .on('dragleave', () => drop.draggedOut)
}
