import { AssistantCitation } from '@harness/contracts/assistant-citation'
import { groupLook } from '@harness/contracts/coordination'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { iconElement, providerIconElement } from '#components/Icon'

import type { DraftImage, FileRejection } from '../attachment-draft.ts'
import { FileRejections } from '../attachment-draft.ts'
import type { ChipNodes } from '../chip-field-surface.ts'
import { attachChipField } from '../chip-field.ts'
import { isCitation, isCommented } from '../citation-chips.ts'
import { copyCitations, pastedCitations } from '../citation-clipboard.ts'
import { attachCitationField, citationFace } from '../citation-field.ts'
import { pastedCitationEdit } from '../citation-paste.ts'
import { listenForFocus } from '../composer-field.ts'
import type { ComposerField } from '../composer-field.ts'
import { attachComposerFocus } from '../composer-focus.ts'
import { Caret } from '../composer-trigger.ts'
import { attachComposerWrap } from '../composer-wrap.ts'
import { fileName } from '../file-mentions.ts'
import { insertedImages, renewedChip, unchippedCount } from '../image-chips.ts'
import { savedGroup } from '../mention-catalog.ts'
import type { MentionScope } from '../mention-catalog.ts'
import { ChipTarget, MessageDraft, sameMessage } from '../message-draft.ts'
import { attachReferenceDrag, droppedReference } from '../reference-drag.ts'
import { copiedText, pastedEdit } from '../reference-text.ts'
import type { FieldDrawer } from './ComposerDrawer.ts'
import { groupMarkElement } from './GroupMark.ts'
import { mentionChipClass, mentionThumbnailClass, referenceKinds } from './MentionChip.ts'

const ShownMessage = Schema.declare(Schema.is(MessageDraft), {
  toEquivalence: () => sameMessage,
})

interface MessageField extends HTMLElement {
  mentionScope?: MentionScope | undefined
}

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

const chipFace = (
  { ownerDocument: document, mentionScope: scope }: MessageField,
  target: ChipTarget,
  label: string,
) =>
  ChipTarget.match(target, {
    Image: ({ file }) => ({ mark: imagePreview(document, file), name: label }),
    File: ({ path }) => ({ mark: iconElement(document, 'fileCode'), name: fileName(path) }),
    Worker: ({ provider }) => ({
      mark: providerIconElement(document, provider),
      name: label.slice(1),
    }),
    Thread: () => ({ mark: iconElement(document, 'thought'), name: label.slice(1) }),
    Group: ({ group }) => ({
      mark: groupMarkElement(document, groupLook(savedGroup(scope, group) ?? {})),
      name: label.slice(1),
    }),
    Citation: () => ({ mark: iconElement(document, 'quote'), name: label }),
    FileCitation: () => ({ mark: iconElement(document, 'quote'), name: label }),
    TerminalCitation: () => ({ mark: iconElement(document, 'terminal'), name: label }),
    Skill: ({ name }) => ({ mark: iconElement(document, 'package'), name }),
  })

const citationParts = (document: Document, target: ChipTarget, mark: Element, label: string) => {
  if (!isCitation(target)) {
    return undefined
  }

  const commented = isCommented(target)

  const { source, edit } = citationFace(
    document,
    mark,
    label,
    commented && target.citation.comment !== undefined,
  )

  edit.append(iconElement(document, 'pen'))

  return commented ? [source, edit] : [source]
}

type PlacedChips = {
  readonly chipOf: Map<ChipTarget, HTMLElement>
  readonly targetOf: WeakMap<Element, ChipTarget>
}

const chipNodes = (field: MessageField, placed: PlacedChips): ChipNodes<ChipTarget> => ({
  make: (target, label) => {
    const document = field.ownerDocument
    const chip = document.createElement('span')
    const name = document.createElement('span')
    const face = chipFace(field, target, label)

    chip.className = mentionChipClass

    chip.dataset['reference'] = referenceKinds[target._tag]

    name.textContent = face.name

    chip.append(...(citationParts(document, target, face.mark, face.name) ?? [face.mark, name]))

    placed.chipOf.set(target, chip)

    placed.targetOf.set(chip, target)

    return chip
  },
  release: (chip) => {
    const target = placed.targetOf.get(chip)

    if (target !== undefined) {
      placed.chipOf.delete(target)
    }

    for (const image of chip.querySelectorAll('img')) {
      URL.revokeObjectURL(image.src)
    }
  },
})

const FieldChange = Schema.TaggedUnion({
  Edited: { message: ShownMessage, caret: Caret, rejected: FileRejections },
  Moved: { caret: Caret },
  Followed: { citation: AssistantCitation },
})

export type FieldChange = typeof FieldChange.Type

export const imageDropZone = 'data-image-drop'

declare global {
  interface HTMLElementTagNameMap {
    'message-field': MessageField
  }
}

const messageField = Html.customElement({
  tag: 'message-field',
  events: { 'field-change': FieldChange },
})

export const ChipEditor = Mount.makeStream(
  'ChipEditor',
  {
    args: {
      value: ShownMessage,
      readOnly: Schema.Boolean,
      acceptsImages: Schema.Boolean,
      unchipped: Schema.optionalKey(Schema.Int),
      historyScope: Schema.optionalKey(Schema.String),
      autofocus: Schema.optionalKey(Schema.Boolean),
      openOnlyIfFree: Schema.optionalKey(Schema.Boolean),
      owns: Schema.optionalKey(Schema.Boolean),
      claims: Schema.optionalKey(Schema.Boolean),
    },
  },
  (
    node: MessageField,
    {
      value,
      readOnly,
      acceptsImages,
      autofocus,
      openOnlyIfFree,
      owns,
      claims,
      unchipped,
      historyScope,
    },
    changes,
  ) =>
    typeof MutationObserver === 'undefined'
      ? Stream.never
      : Stream.callback<FieldChange>((queue) => {
          let extra = unchipped ?? 0
          let editable = !readOnly
          const zone = node.closest<HTMLElement>(`[${imageDropZone}]`) ?? node
          const placed: PlacedChips = { chipOf: new Map(), targetOf: new WeakMap() }

          const publish = (detail: FieldChange) => {
            const event = new CustomEvent('field-change', { detail, cancelable: true })

            if (node.dispatchEvent(event)) {
              Queue.offerUnsafe(queue, detail)
            }
          }

          return Effect.gen(function* () {
            const field = yield* Effect.acquireRelease(
              Effect.sync(() =>
                attachChipField<ChipTarget, FileRejection>(
                  node,
                  value,
                  { readOnly, acceptsFiles: acceptsImages, historyScope },
                  {
                    zone,
                    same: sameMessage,
                    chips: chipNodes(node, placed),
                    fileEdit: (message, at, files) => insertedImages(message, at, files, extra),
                    pasted: (message, at, text, clipboard) => {
                      const copied = node.hasAttribute('data-cites')
                        ? pastedCitations(clipboard)
                        : undefined

                      const scope = node.mentionScope

                      return (
                        (copied && pastedCitationEdit(message, at, copied, scope)) ??
                        pastedEdit(message, at, text, scope)
                      )
                    },
                    tooLong: 'TextTooLong',
                    copied: (message, clipboard) => {
                      copyCitations(message, clipboard)

                      return copiedText(message.text, message.mentions)
                    },
                    renewed: renewedChip,
                    changed: (message, caret, rejected) =>
                      publish({ _tag: 'Edited', message, caret, rejected }),
                    moved: (caret) => publish({ _tag: 'Moved', caret }),
                  },
                ),
              ),
              (attached) => Effect.sync(attached.detach),
            )

            const citations = yield* Effect.acquireRelease(
              Effect.sync(() =>
                attachCitationField({
                  node,
                  field,
                  chipOf: (target) => placed.chipOf.get(target),
                  targetOf: (chip) => placed.targetOf.get(chip),
                  editable: () => editable,
                  followed: (citation) => publish({ _tag: 'Followed', citation }),
                }),
              ),
              (attached) => Effect.sync(attached.detach),
            )

            const focus = yield* Effect.acquireRelease(
              Effect.sync(() =>
                attachComposerFocus(
                  node,
                  {
                    autofocus: autofocus === true,
                    openOnlyIfFree: openOnlyIfFree === true,
                    readOnly,
                    owns: owns !== false,
                    claims: claims === true,
                  },
                  field.focus,
                ),
              ),
              (attached) => Effect.sync(attached.detach),
            )

            yield* Effect.acquireRelease(
              Effect.sync(() => listenForFocus(node, () => field.focus('Kept'))),
              (stop) => Effect.sync(stop),
            )

            yield* Effect.acquireRelease(
              Effect.sync(() =>
                attachReferenceDrag({
                  zone,
                  accepts: () => editable,
                  dropped: (reference) =>
                    field.insert((message, at) =>
                      droppedReference(message, at, reference, node.mentionScope),
                    ),
                }),
              ),
              (detach) => Effect.sync(detach),
            )

            yield* Effect.acquireRelease(
              Effect.sync(() => attachComposerWrap(node)),
              (detach) => Effect.sync(detach),
            )

            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                extra = next.unchipped ?? 0

                editable = !next.readOnly

                field.receive(next.value, {
                  readOnly: next.readOnly,
                  acceptsFiles: next.acceptsImages,
                  historyScope: next.historyScope,
                })

                citations.received()

                focus.receive({
                  autofocus: next.autofocus === true,
                  openOnlyIfFree: next.openOnlyIfFree === true,
                  readOnly: next.readOnly,
                  owns: next.owns !== false,
                  claims: next.claims === true,
                })
              }),
            ).pipe(Effect.forkScoped)
          })
        }),
)

export type FieldKeys<M> = {
  readonly escape: M | undefined
  readonly previous: M | undefined
  readonly next: M | undefined
}

export type ComposerFocus = { readonly owns: boolean; readonly claims: boolean }

type Field<M> = {
  readonly message: MessageDraft
  readonly placeholder: string
  readonly readOnly: boolean
  readonly edit:
    | ((message: MessageDraft, caret: Caret, rejected: ReadonlyArray<FileRejection>) => M)
    | undefined
  readonly moved: ((caret: Caret) => M) | undefined
  readonly entered: (() => M) | undefined
  readonly followed?: ((citation: AssistantCitation) => M) | undefined
  readonly images: ReadonlyArray<DraftImage> | undefined
  readonly drawer: FieldDrawer<M> | undefined
  readonly keys?: FieldKeys<M>
  readonly mentionScope?: MentionScope | undefined
  readonly historyScope?: string
  readonly autofocusKey?: string
  readonly openOnlyIfFree?: boolean
  readonly label?: string
  readonly focus?: ComposerFocus | undefined
  readonly ref?: typeof ComposerField
}

const changeMessage = <M>(field: Field<M>, change: FieldChange) => {
  switch (change._tag) {
    case 'Edited':
      return field.edit?.(change.message, change.caret, change.rejected ?? [])
    case 'Moved':
      return field.moved?.(change.caret)
    case 'Followed':
      return field.followed?.(change.citation)
  }
}

const isPlain = ({ shift, alt, ctrl, meta, repeat }: Html.KeyPayload) =>
  !shift && !alt && !ctrl && !meta && !repeat

const plainKeys = { Escape: 'escape', ArrowUp: 'previous', ArrowDown: 'next' } as const

const isPlainKey = (key: string): key is keyof typeof plainKeys => Object.hasOwn(plainKeys, key)

const plainKey = <M>(keys: FieldKeys<M> | undefined, press: Html.KeyPayload) =>
  keys !== undefined && isPlain(press) && isPlainKey(press.key)
    ? keys[plainKeys[press.key]]
    : undefined

const pressedKey = <M>(field: Field<M>, press: Html.KeyPayload) => {
  if (press.repeat && !press.shift && (press.key === 'Enter' || press.key === 'Tab')) {
    return undefined
  }

  if (press.key === 'Enter' && !press.shift) {
    return field.entered?.()
  }

  return field.drawer === undefined ? plainKey(field.keys, press) : field.drawer.pressed(press)
}

const identified = <M>(h: Html.H<M>, { autofocusKey, ref }: Field<M>) => {
  const host = messageField(h)
  const keyed = autofocusKey === undefined ? host : host.key(autofocusKey)

  return ref === undefined ? keyed : keyed.ref(ref)
}

const focusFlags = <M>({ autofocusKey, focus, openOnlyIfFree }: Field<M>) => ({
  ...(autofocusKey !== undefined && { autofocus: true }),
  ...(openOnlyIfFree && { openOnlyIfFree: true }),
  ...(focus?.owns === false && { owns: false }),
  ...(focus?.claims && { claims: true }),
})

export const chipEditor = <M>(h: Html.H<M>, field: Field<M>) => {
  const { historyScope, label = 'Message draft' } = field
  const unchipped = unchippedCount(field.message, field.images)

  return identified(h, field)
    .class('message-field')
    .attrs({
      role: 'textbox',
      contenteditable: 'true',
      spellcheck: 'true',
      'aria-multiline': 'true',
      'aria-label': label,
      'aria-placeholder': field.placeholder || undefined,
      'aria-readonly': field.readOnly ? 'true' : undefined,
      'aria-controls': field.drawer?.list,
      'aria-activedescendant': field.drawer?.active,
      'data-cites': field.followed && '',
    })
    .prop('mentionScope', field.mentionScope)
    .on('field-change', (change) => changeMessage(field, change), { preventDefault: true })
    .on('keydown', (press) => (press.composing ? undefined : pressedKey(field, press)), {
      preventDefault: true,
    })
    .onMount(
      ChipEditor({
        value: field.message,
        readOnly: field.readOnly,
        acceptsImages: field.images !== undefined,
        ...(unchipped > 0 && { unchipped }),
        ...(historyScope !== undefined && { historyScope }),
        ...focusFlags(field),
      }).pipe(Mount.map((change) => changeMessage(field, change) ?? Component.noop)),
    )
}
