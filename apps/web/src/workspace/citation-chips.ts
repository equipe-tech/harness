import {
  citationCountLimit,
  citationLabel,
  withCitationComment,
} from '@harness/contracts/assistant-citation'
import type { AssistantCitation } from '@harness/contracts/assistant-citation'
import {
  fileCitationLabel,
  terminalCitationLabel,
  withFileComment,
} from '@harness/contracts/source-citation'

import { applyEdit, insertedChips } from './chip-text.ts'
import type { ChipLabel, Edited, TextRange } from './chip-text.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { fitsRequest } from './request-size.ts'

export type CitationTarget = Extract<
  ChipTarget,
  { _tag: 'Citation' | 'FileCitation' | 'TerminalCitation' }
>

const citationTags = new Set<string>([
  'Citation',
  'FileCitation',
  'TerminalCitation',
] satisfies ReadonlyArray<CitationTarget['_tag']>)

export const isCitation = <T extends { readonly _tag: string }>(
  target: T,
): target is Extract<T, { _tag: CitationTarget['_tag'] }> => citationTags.has(target._tag)

export type CommentedTarget = Exclude<CitationTarget, { _tag: 'TerminalCitation' }>

export type SourceTarget = Exclude<CitationTarget, { _tag: 'Citation' }>

export const isCommented = ChipTarget.isAnyOf(['Citation', 'FileCitation'])

type CitationChip<T extends CitationTarget> = ChipLabel<ChipTarget> & { readonly target: T }

export const citationChip = (
  citation: AssistantCitation,
): CitationChip<Extract<ChipTarget, { _tag: 'Citation' }>> => ({
  label: citationLabel(citation),
  target: ChipTarget.Citation({ citation }),
})

export const sourceChip = (target: SourceTarget): CitationChip<SourceTarget> => ({
  label:
    target._tag === 'FileCitation'
      ? fileCitationLabel(target.citation)
      : terminalCitationLabel(target.citation),
  target,
})

const commentedChip = (target: CommentedTarget, comment: string) =>
  target._tag === 'Citation'
    ? citationChip(withCitationComment(target.citation, comment))
    : sourceChip(ChipTarget.FileCitation({ citation: withFileComment(target.citation, comment) }))

const fitsCitations = (text: string, targets: ReadonlyArray<ChipTarget>) => {
  const citations = targets.filter((target) => isCitation(target))

  return citations.length <= citationCountLimit && fitsRequest(text, citations)
}

export const citationsFit = ({ text, mentions }: MessageDraft) =>
  fitsCitations(
    text,
    mentions.map(({ target }) => target),
  )

export const hasCitationRoom = ({ text, mentions }: MessageDraft, added: CitationTarget) =>
  fitsCitations(text, [...mentions.map(({ target }) => target), added])

export type AddedSpaces = { readonly before: boolean; readonly after: boolean }

export const citedMessage = (
  message: MessageDraft,
  at: TextRange,
  chip: CitationChip<CitationTarget>,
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
  target: CommentedTarget,
  comment: string,
  caret: number,
): Recommented => {
  const chip = message.mentions.find((mention) => mention.target === target)

  if (chip === undefined) {
    return { edited: unchanged(message, caret), saved: false }
  }

  if (comment.trim() === (target.citation.comment ?? '')) {
    return { edited: unchanged(message, caretAfter(message, chip.end)), saved: true }
  }

  const next = commentedChip(target, comment)

  const edited = applyEdit(message, chip, {
    text: next.label,
    mentions: [{ start: 0, end: next.label.length, target: next.target }],
  })

  return edited.cut || !citationsFit(edited.value)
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
