import { Effect, Queue, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { iconElement, providerIconElement } from '#components/Icon'

import { pickedImages } from '../attachment-draft.ts'
import type { ChipNodes } from '../chip-field-surface.ts'
import { attachChipField } from '../chip-field.ts'
import { attachComposerFocus } from '../composer-focus.ts'
import { Caret } from '../composer-trigger.ts'
import { fileName } from '../file-mentions.ts'
import { renewedChip } from '../image-chips.ts'
import { ChipTarget, MessageDraft, sameMessage } from '../message-draft.ts'
import type { FieldDrawer } from './ComposerDrawer.ts'
import { mentionChipClass, mentionThumbnailClass } from './MentionChip.ts'

const ShownMessage = Schema.declare(Schema.is(MessageDraft), {
  toEquivalence: () => sameMessage,
})

const imagePreview = (document: Document, file: File) => {
  const thumbnail = document.createElement('span')
  const image = document.createElement('img')

  thumbnail.className = mentionThumbnailClass

  thumbnail.setAttribute('aria-hidden', 'true')

  image.alt = ''
  image.src = URL.createObjectURL(file)

  thumbnail.append(image)

  return thumbnail
}

const chipFace = (document: Document, target: ChipTarget, label: string) =>
  ChipTarget.match(target, {
    Image: ({ file }) => ({ mark: imagePreview(document, file), name: label }),
    File: ({ path }) => ({ mark: iconElement(document, 'fileCode'), name: fileName(path) }),
    Worker: ({ provider }) => ({
      mark: providerIconElement(document, provider),
      name: label.slice(1),
    }),
    Skill: ({ name }) => ({ mark: iconElement(document, 'package'), name }),
  })

const chipNodes = (document: Document): ChipNodes<ChipTarget> => ({
  make: (target, label) => {
    const chip = document.createElement('span')
    const name = document.createElement('span')
    const face = chipFace(document, target, label)

    chip.className = mentionChipClass

    name.textContent = face.name

    chip.append(face.mark, name)

    return chip
  },
  release: (chip) => {
    for (const image of chip.querySelectorAll('img')) {
      URL.revokeObjectURL(image.src)
    }
  },
})

const FieldChange = Schema.TaggedUnion({
  Edited: { message: ShownMessage, caret: Caret },
  Moved: { caret: Caret },
})

export type FieldChange = typeof FieldChange.Type

export const imageDropZone = 'data-image-drop'

const messageField = Html.customElement({
  tag: 'message-field',
  events: { 'field-change': FieldChange },
})

const fileChips = (files: ReadonlyArray<File>) =>
  pickedImages(files).map((image) => ({ label: image.file.name, target: ChipTarget.Image(image) }))

export const ChipEditor = Mount.makeStream(
  'ChipEditor',
  {
    args: {
      value: ShownMessage,
      readOnly: Schema.Boolean,
      acceptsImages: Schema.Boolean,
      autofocus: Schema.optionalKey(Schema.Boolean),
    },
  },
  (node: HTMLElement, { value, readOnly, acceptsImages, autofocus }, changes) =>
    typeof MutationObserver === 'undefined'
      ? Stream.never
      : Stream.callback<FieldChange>((queue) => {
          const publish = (detail: FieldChange) => {
            const event = new CustomEvent('field-change', { detail, cancelable: true })

            if (node.dispatchEvent(event)) {
              Queue.offerUnsafe(queue, detail)
            }
          }

          return Effect.gen(function* () {
            const field = yield* Effect.acquireRelease(
              Effect.sync(() =>
                attachChipField(
                  node,
                  value,
                  { readOnly, acceptsFiles: acceptsImages },
                  {
                    zone: node.closest<HTMLElement>(`[${imageDropZone}]`) ?? node,
                    same: sameMessage,
                    chips: chipNodes(node.ownerDocument),
                    fileChips,
                    renewed: renewedChip,
                    changed: (message, caret) => publish({ _tag: 'Edited', message, caret }),
                    moved: (caret) => publish({ _tag: 'Moved', caret }),
                  },
                ),
              ),
              (attached) => Effect.sync(attached.detach),
            )

            const focus = yield* Effect.acquireRelease(
              Effect.sync(() =>
                attachComposerFocus(node, { autofocus: autofocus === true, readOnly }, field.focus),
              ),
              (attached) => Effect.sync(attached.detach),
            )

            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                field.receive(next.value, {
                  readOnly: next.readOnly,
                  acceptsFiles: next.acceptsImages,
                })

                focus.receive({ autofocus: next.autofocus === true, readOnly: next.readOnly })
              }),
            ).pipe(Effect.forkScoped)
          })
        }),
)

type Drop<M> = { readonly draggedIn: M; readonly draggedOut: M }

export type FieldKeys<M> = {
  readonly escape: M | undefined
  readonly previous: M | undefined
  readonly next: M | undefined
}

type Field<M> = {
  readonly message: MessageDraft
  readonly placeholder: string
  readonly readOnly: boolean
  readonly edit: ((message: MessageDraft, caret: Caret) => M) | undefined
  readonly moved: ((caret: Caret) => M) | undefined
  readonly submit: (() => M) | undefined
  readonly drop: Drop<M> | undefined
  readonly drawer: FieldDrawer<M> | undefined
  readonly keys?: FieldKeys<M>
  readonly autofocusKey?: string
}

const changeMessage = <M>(field: Field<M>, change: FieldChange) =>
  change._tag === 'Edited'
    ? field.edit?.(change.message, change.caret)
    : field.moved?.(change.caret)

const isPlain = ({ shift, alt, ctrl, meta, repeat }: Html.KeyPayload) =>
  !shift && !alt && !ctrl && !meta && !repeat

const plainKeys = { Escape: 'escape', ArrowUp: 'previous', ArrowDown: 'next' } as const

const isPlainKey = (key: string): key is keyof typeof plainKeys => Object.hasOwn(plainKeys, key)

const plainKey = <M>(keys: FieldKeys<M> | undefined, press: Html.KeyPayload) =>
  keys !== undefined && isPlain(press) && isPlainKey(press.key)
    ? keys[plainKeys[press.key]]
    : undefined

const pressedKey = <M>(field: Field<M>, press: Html.KeyPayload) =>
  field.drawer?.pressed(press) ??
  (press.key === 'Enter' && !press.shift ? field.submit?.() : undefined) ??
  (field.drawer === undefined ? plainKey(field.keys, press) : undefined)

export const chipEditor = <M>(h: Html.H<M>, field: Field<M>) => {
  const { autofocusKey } = field
  const host = messageField(h)

  const editor = (autofocusKey === undefined ? host : host.key(autofocusKey))
    .class('message-field')
    .attrs({
      role: 'textbox',
      contenteditable: 'true',
      spellcheck: 'true',
      'aria-multiline': 'true',
      'aria-label': 'Message draft',
      'aria-placeholder': field.placeholder || undefined,
      'aria-readonly': field.readOnly ? 'true' : undefined,
      'aria-controls': field.drawer?.list,
      'aria-activedescendant': field.drawer?.active,
    })
    .on('field-change', (change) => changeMessage(field, change), { preventDefault: true })
    .on('keydown', (press) => (press.composing ? undefined : pressedKey(field, press)), {
      preventDefault: true,
    })
    .onMount(
      ChipEditor({
        value: field.message,
        readOnly: field.readOnly,
        acceptsImages: field.drop !== undefined,
        ...(autofocusKey !== undefined && { autofocus: true }),
      }).pipe(Mount.map((change) => changeMessage(field, change) ?? Component.noop)),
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
