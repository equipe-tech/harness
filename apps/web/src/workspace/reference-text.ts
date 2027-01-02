import { citationPlainText } from '@harness/contracts/assistant-citation'
import {
  groupReference,
  namedMentionLabel,
  threadReference,
  writtenReferences,
} from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import {
  fileCitationPlainText,
  terminalCitationPlainText,
} from '@harness/contracts/source-citation'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { applyEdit } from './chip-text.ts'
import type { Chip, ChipLabel, Edited, TextRange } from './chip-text.ts'
import { withInertReferences } from './demoted-chips.ts'
import { mentionedGroup, mentionedThread } from './mention-catalog.ts'
import type { MentionScope } from './mention-catalog.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { userCodeRanges } from './user-message-parts.ts'

export const threadMention = ({ id, title }: ThreadSummary): ChipLabel<ChipTarget> => ({
  label: namedMentionLabel(title),
  target: ChipTarget.Thread({ thread: id }),
})

export const groupMention = ({
  id,
  name,
}: NonNullable<ThreadSummary['group']>): ChipLabel<ChipTarget> => ({
  label: namedMentionLabel(name),
  target: ChipTarget.Group({ group: id }),
})

type WrittenReference = ReturnType<typeof writtenReferences>[number]

const namedReference = (scope: MentionScope, target: WrittenReference['target']) => {
  if (target._tag === 'Thread') {
    const thread = mentionedThread(scope, target.thread)

    return thread && threadMention(thread)
  }

  const group = mentionedGroup(scope, target.group)

  return group && groupMention(group)
}

const codeIn = (text: string) => {
  const ranges = userCodeRanges(text)
  let code = ranges.next()

  return (offset: number) => {
    while (!code.done && code.value.end <= offset) {
      code = ranges.next()
    }

    return !code.done && code.value.start <= offset
  }
}

const alone = { before: '', after: '' }

export const pastedMessage = (
  text: string,
  scope: MentionScope | undefined,
  { before, after }: { readonly before: string; readonly after: string } = alone,
): MessageDraft => {
  const written = scope === undefined ? [] : writtenReferences(text)

  if (scope === undefined || written.length === 0) {
    return { text, mentions: [] }
  }

  const inCode = codeIn(before + text + after)
  const mentions: Array<Chip<ChipTarget>> = []
  let pasted = ''
  let offset = 0

  for (const { start, end, target } of written) {
    const named = inCode(before.length + start) ? undefined : namedReference(scope, target)

    if (named !== undefined) {
      pasted += text.slice(offset, start)

      mentions.push({
        start: pasted.length,
        end: pasted.length + named.label.length,
        target: named.target,
      })

      pasted += named.label

      offset = end
    }
  }

  return { text: pasted + text.slice(offset), mentions }
}

export const pastedEdit = (
  value: MessageDraft,
  at: TextRange,
  text: string,
  scope: MentionScope | undefined,
): Edited<ChipTarget> => {
  const around = { before: value.text.slice(0, at.start), after: value.text.slice(at.end) }
  const edited = applyEdit(value, at, pastedMessage(text, scope, around))

  if (!edited.cut) {
    return edited
  }

  const inCode = codeIn(edited.value.text)

  const hidden = edited.value.mentions.some(
    ({ start }) => start >= at.start && start < edited.caret && inCode(start),
  )

  return hidden ? applyEdit(value, at, { text, mentions: [] }) : edited
}

const reference = (target: ChipTarget | Mention['target']) => {
  switch (target._tag) {
    case 'Thread':
      return threadReference(target.thread)
    case 'Group':
      return groupReference(target.group)
    default:
      return undefined
  }
}

type CopiedTarget = ChipTarget | Mention['target']

type CitationCopy = 'Quotes' | 'Chips'

type Marker = {
  readonly start: number
  readonly end: number
  readonly marker: string
  readonly target?: CopiedTarget | null
}

const quotedText = (target: CopiedTarget) => {
  switch (target._tag) {
    case 'Citation':
      return citationPlainText(target.citation)
    case 'FileCitation':
      return fileCitationPlainText(target.citation)
    case 'TerminalCitation':
      return terminalCitationPlainText(target.citation)
    default:
      return undefined
  }
}

const copiedMarker = (
  text: string,
  { start, end, target }: Chip<CopiedTarget>,
  citations: CitationCopy,
): ReadonlyArray<Marker> => {
  const quote = quotedText(target)

  if (quote !== undefined) {
    return citations === 'Chips'
      ? [{ start, end, marker: text.slice(start, end), target }]
      : [{ start, end, marker: quote }]
  }

  const marker = reference(target)

  return marker === undefined ? [] : [{ start, end, marker, target: null }]
}

export const copiedChips = (
  text: string,
  mentions: ReadonlyArray<Chip<CopiedTarget>>,
  citations: CitationCopy,
) => {
  const markers = [
    ...writtenReferences(text, mentions).map(({ start, end }): Marker => ({
      start,
      end,
      marker: text.slice(start, end),
      target: null,
    })),
    ...mentions.flatMap((mention) => copiedMarker(text, mention, citations)),
  ].toSorted((first, second) => first.start - second.start)

  const kept: Array<Chip<CopiedTarget | null>> = []
  let copied = ''
  let offset = 0

  for (const { start, end, marker, target } of markers) {
    copied += text.slice(offset, start)

    if (target !== undefined) {
      kept.push({ start: copied.length, end: copied.length + marker.length, target })
    }

    copied += marker

    offset = end
  }

  return withInertReferences({ text: copied + text.slice(offset), mentions: kept })
}

export const copiedText = (text: string, mentions: ReadonlyArray<Chip<CopiedTarget>>) =>
  copiedChips(text, mentions, 'Quotes').text
