import { citationCommentLimit } from '@harness/contracts/assistant-citation'
import type { AssistantCitation } from '@harness/contracts/assistant-citation'
import { fileCitationCommentLimit } from '@harness/contracts/source-citation'

import type { ChipField } from './chip-field-options.ts'
import type { Edited, TextRange } from './chip-text.ts'
import {
  citationChip,
  citedMessage,
  hasCitationRoom,
  isCitation,
  isCommented,
  recommented,
  sourceChip,
  uncited,
} from './citation-chips.ts'
import type {
  AddedSpaces,
  CitationTarget,
  CommentedTarget,
  SourceTarget,
} from './citation-chips.ts'
import type { CommentSource } from './citation-comment-source.ts'
import { openCitationComment } from './citation-comment.ts'
import { showCitationDetails } from './citation-details.ts'
import type { ChipTarget, MessageDraft } from './message-draft.ts'
import { isElement } from './reference-drag.ts'

type Cite = (citation: AssistantCitation, passage: CommentSource | undefined) => boolean

const citeFields = new WeakMap<HTMLElement, Cite>()

type CiteSource = (target: SourceTarget, focused: boolean) => boolean

const sourceFields = new WeakMap<HTMLElement, CiteSource>()

export const citeSourceInField = (field: HTMLElement, target: SourceTarget, focused: boolean) =>
  sourceFields.get(field)?.(target, focused) ?? false

export const citeInField = (
  field: HTMLElement,
  citation: AssistantCitation,
  passage: CommentSource | undefined,
) => citeFields.get(field)?.(citation, passage) ?? false

const commentTrigger = 'citation-chip-comment'

const sourceTrigger = 'citation-chip-source'

export const citationFace = (
  document: Document,
  mark: Element,
  label: string,
  comment: boolean,
) => {
  const source = document.createElement('button')
  const name = document.createElement('span')
  const edit = document.createElement('button')

  name.className = 'truncate'

  name.textContent = label

  source.type = 'button'

  source.className = sourceTrigger

  source.setAttribute('aria-label', `View cited text: ${label}`)

  source.append(mark, name)

  edit.type = 'button'

  edit.className = commentTrigger

  edit.setAttribute('aria-label', comment ? 'Edit citation comment' : 'Add comment to citation')

  return { source, edit }
}

type Cited = { readonly added: AddedSpaces; readonly passage: CommentSource | undefined }

type CitationField = {
  readonly node: HTMLElement
  readonly field: ChipField<ChipTarget>
  readonly chipOf: (target: ChipTarget) => HTMLElement | undefined
  readonly targetOf: (chip: Element) => ChipTarget | undefined
  readonly editable: () => boolean
  readonly followed: (citation: AssistantCitation) => void
}

const clamped = (chip: DOMRect, field: DOMRect) =>
  new DOMRect(
    chip.x,
    Math.min(Math.max(chip.y, field.top), field.bottom - chip.height),
    chip.width,
    chip.height,
  )

const keepInButton = (event: KeyboardEvent) => {
  if (isElement(event.target) && event.target.closest('button') !== null) {
    event.stopPropagation()
  }
}

export const attachCitationField = ({
  node,
  field,
  chipOf,
  targetOf,
  editable,
  followed,
}: CitationField) => {
  const listening = new AbortController()
  const { signal } = listening

  let open:
    | (ReturnType<typeof openCitationComment> & { readonly target: CitationTarget })
    | undefined

  const revise = (edit: (message: MessageDraft, at: TextRange) => Edited<ChipTarget>) =>
    field.insert(edit, false)

  const comment = (target: CommentedTarget, cited?: Cited) => {
    open?.left(false)

    if (open !== undefined) {
      return
    }

    open = {
      target,
      ...openCitationComment({
        document: node.ownerDocument,
        citation: target._tag === 'Citation' ? target.citation : undefined,
        comment: target.citation.comment,
        limit: target._tag === 'Citation' ? citationCommentLimit : fileCitationCommentLimit,
        passage: cited?.passage,
        field: node,
        pencil: () => {
          const pencil = chipOf(target)?.querySelector(`.${commentTrigger}`)

          return pencil
            ? clamped(pencil.getBoundingClientRect(), node.getBoundingClientRect())
            : undefined
        },
        save: (text) => {
          let saved = false

          revise((message, at) => {
            const revised = recommented(message, target, text, at.end)

            saved = revised.saved

            return revised.edited
          })

          return saved
        },
        send: () => node.closest('form')?.requestSubmit(),
        cancel: () => {
          if (cited !== undefined) {
            revise((message, at) => uncited(message, target, cited.added, at.end))
          }
        },
        focusComposer: () => field.focus('Kept'),
        closed: () => {
          open = undefined
        },
      }),
    }
  }

  const placed = (chip: Parameters<typeof citedMessage>[2], focused: boolean) => {
    if (!editable() || !hasCitationRoom(field.value(), chip.target)) {
      return undefined
    }

    let added: AddedSpaces | undefined

    field.insert((message, at) => {
      const cited = citedMessage(message, at, chip)

      added = cited.added

      return cited.edited
    }, focused)

    return added
  }

  const cite: Cite = (citation, passage) => {
    const chip = citationChip(citation)
    const added = placed(chip, true)

    if (added === undefined) {
      return false
    }

    comment(chip.target, { added, passage })

    return true
  }

  const citeSource: CiteSource = (target, focused) =>
    placed(sourceChip(target), focused) !== undefined

  const opened = (chip: HTMLElement, target: CitationTarget) => {
    if (target._tag === 'Citation') {
      followed(target.citation)
    } else {
      showCitationDetails(chip, target)
    }
  }

  const clicked = (event: MouseEvent) => {
    const button = isElement(event.target) ? event.target.closest('button') : null
    const chip = button?.parentElement
    const target = chip ? targetOf(chip) : undefined

    if (!button || target === undefined || !isCitation(target)) {
      return
    }

    event.preventDefault()

    if (!button.classList.contains(commentTrigger)) {
      opened(button, target)
    } else if (editable() && isCommented(target)) {
      comment(target)
    }
  }

  citeFields.set(node, cite)

  sourceFields.set(node, citeSource)

  node.addEventListener('click', clicked, { signal })

  node.addEventListener('keydown', keepInButton, { capture: true, signal })

  return {
    received: () => {
      if (open && !field.value().mentions.some(({ target }) => target === open?.target)) {
        open.close()
      }
    },
    detach: () => {
      open?.left(false)

      open?.close()

      listening.abort()

      citeFields.delete(node)

      sourceFields.delete(node)
    },
  }
}
