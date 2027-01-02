import {
  citationCountLimit,
  citationLabel,
  withCitationComment,
} from '@harness/contracts/assistant-citation'
import type { AssistantCitation } from '@harness/contracts/assistant-citation'

import { applyEdit, insertedChips } from './chip-text.ts'
import type { ChipLabel, Edited, TextRange } from './chip-text.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'

export const isCitation = ChipTarget.is('Citation')

export type CitationTarget = Extract<ChipTarget, { _tag: 'Citation' }>

export const citationChip = (
  citation: AssistantCitation,
): ChipLabel<ChipTarget> & { readonly target: CitationTarget } => ({
  label: citationLabel(citation),
  target: ChipTarget.Citation({ citation }),
})

export const citationCount = ({ mentions }: MessageDraft) =>
  mentions.filter(({ target }) => isCitation(target)).length

export const hasCitationRoom = (message: MessageDraft) =>
  citationCount(message) < citationCountLimit

export type AddedSpaces = { readonly before: boolean; readonly after: boolean }

export const citedMessage = (
  message: MessageDraft,
  at: TextRange,
  chip: ReturnType<typeof citationChip>,
) => {
  const edited = insertedChips(message, at, [chip])
  const placed = edited.value.mentions.find(({ target }) => target === chip.target)

  if (edited.cut || placed === undefined) {
    return { edited: { value: message, caret: at.end, cut: true }, added: undefined }
  }

  const added: AddedSpaces = {
    before: placed.start > at.start,
    after: edited.caret > placed.end,
  }

  return { edited, added }
}

const unchanged = (value: MessageDraft, caret: number): Edited<ChipTarget> => ({ value, caret })

const caretAfter = ({ text }: MessageDraft, end: number) =>
  end + 1 === text.length && text[end] === ' ' ? end + 1 : end

type Recommented = { readonly edited: Edited<ChipTarget>; readonly saved: boolean }

export const recommented = (
  message: MessageDraft,
  target: CitationTarget,
  comment: string,
  caret: number,
): Recommented => {
  const chip = message.mentions.find((mention) => mention.target === target)

  if (chip === undefined) {
    return { edited: unchanged(message, caret), saved: false }
  }

  const citation = withCitationComment(target.citation, comment)

  if (citation.comment === target.citation.comment) {
    return { edited: unchanged(message, caretAfter(message, chip.end)), saved: true }
  }

  const next = citationChip(citation)

  const edited = applyEdit(message, chip, {
    text: next.label,
    mentions: [{ start: 0, end: next.label.length, target: next.target }],
  })

  return edited.cut
    ? { edited: { ...unchanged(message, caret), cut: true }, saved: false }
    : {
        edited: { ...edited, caret: caretAfter(edited.value, edited.caret) },
        saved: true,
      }
}

export const uncited = (
  message: MessageDraft,
  target: CitationTarget,
  { before, after }: AddedSpaces,
  caret: number,
): Edited<ChipTarget> => {
  const chip = message.mentions.find((mention) => mention.target === target)

  if (chip === undefined) {
    return unchanged(message, caret)
  }

  return applyEdit(message, {
    start: before && message.text[chip.start - 1] === ' ' ? chip.start - 1 : chip.start,
    end: after && message.text[chip.end] === ' ' ? chip.end + 1 : chip.end,
  })
}
