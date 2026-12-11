import type { Mention } from '@harness/contracts/mention'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { caretAt, mappedSelection, withoutChips } from './chip-text.ts'
import type { Chip } from './chip-text.ts'
import { Caret } from './composer-trigger.ts'
import { ChipTarget, emptyMessage, sameMessage } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'

export const HistoryStep = Schema.Literals(['Previous', 'Next'])

type HistoryStep = typeof HistoryStep.Type

export const PromptRecall = Schema.Struct({ sequence: Schema.Int, caret: Caret, placed: Caret })

type PromptRecall = typeof PromptRecall.Type

type SentChip = Chip<ChipTarget | null>

const sentChip = (
  { start, end, target }: Mention,
  workers: ReadonlyArray<ThreadSummary>,
): ReadonlyArray<SentChip> => {
  switch (target._tag) {
    case 'Image':
      return [{ start, end, target: null }]
    case 'File':
      return [{ start, end, target: ChipTarget.File({ path: target.path }) }]
    case 'Skill':
      return [
        { start, end, target: ChipTarget.Skill({ name: target.name, source: target.source }) },
      ]
    case 'Worker': {
      const worker = workers.find(({ id }) => id === target.thread)

      return worker === undefined
        ? []
        : [
            {
              start,
              end,
              target: ChipTarget.Worker({ thread: worker.id, provider: worker.provider }),
            },
          ]
    }
  }
}

const recallable = (
  text: string,
  mentions: ReadonlyArray<Mention>,
  workers: ReadonlyArray<ThreadSummary>,
): MessageDraft => {
  const sent = { text, mentions: mentions.flatMap((mention) => sentChip(mention, workers)) }
  const kept = withoutChips(sent, (target) => target === null)

  return {
    text: kept.text,
    mentions: kept.mentions.flatMap(({ start, end, target }) =>
      target === null ? [] : [{ start, end, target }],
    ),
  }
}

type PromptEntry = { readonly sequence: number; readonly message: MessageDraft }

const promptEntries = (
  timeline: ThreadDetail['timeline'],
  workers: ReadonlyArray<ThreadSummary>,
): ReadonlyArray<PromptEntry> =>
  timeline
    .flatMap((entry) =>
      entry._tag === 'Message' && entry.role === 'User'
        ? [
            {
              sequence: entry.sequence,
              message: recallable(entry.text, entry.mentions ?? [], workers),
            },
          ]
        : [],
    )
    .filter(({ message }) => /\S/u.test(message.text))
    .toReversed()

type HistoryDraft = {
  readonly message: MessageDraft
  readonly images: ReadonlyArray<unknown>
  readonly recall: PromptRecall | null
  readonly sending: boolean
}

type Recalled = Pick<HistoryDraft, 'message' | 'recall'>

const sameCaret = (first: Caret, second: Caret) =>
  first === second ||
  (first !== null && second !== null && first.start === second.start && first.end === second.end)

const onEdge = (text: string, { caret, placed }: PromptRecall, step: HistoryStep) =>
  caret === null ||
  sameCaret(caret, placed) ||
  (caret.start === caret.end && caret.start === (step === 'Previous' ? 0 : text.length))

const recalledAt = (
  before: MessageDraft,
  caret: Caret,
  { sequence, message }: PromptEntry,
): Recalled => {
  const from =
    caret === null ? caretAt(before.text.length) : { ...caret, direction: 'none' as const }

  const { start, end } = mappedSelection(before, message, from)

  const placed = { start, end }

  return { message, recall: { sequence, caret: placed, placed } }
}

const firstRecall = (draft: HistoryDraft, entries: () => ReadonlyArray<PromptEntry>) => {
  const newest = draft.message.text === '' && draft.images.length === 0 ? entries()[0] : undefined

  return newest && recalledAt(draft.message, null, newest)
}

const historyStep = (
  draft: HistoryDraft,
  entries: () => ReadonlyArray<PromptEntry>,
  step: HistoryStep,
): Recalled | undefined => {
  const { recall, message } = draft

  if (recall === null) {
    return step === 'Previous' ? firstRecall(draft, entries) : undefined
  }

  const listed = entries()
  const active = listed.findIndex(({ sequence }) => sequence === recall.sequence)
  const shown = listed[active]

  if (
    shown === undefined ||
    !sameMessage(shown.message, message) ||
    !onEdge(message.text, recall, step)
  ) {
    return undefined
  }

  const differs = (entry: PromptEntry) => !sameMessage(entry.message, message)

  if (step === 'Previous') {
    const older = listed.slice(active + 1).find(differs)

    return older && recalledAt(message, recall.caret, older)
  }

  const newer = listed.slice(0, active).findLast(differs)

  return newer === undefined
    ? { message: emptyMessage, recall: null }
    : recalledAt(message, recall.caret, newer)
}

export const steppedPrompt = (
  draft: HistoryDraft,
  thread: Pick<ThreadDetail, 'timeline'>,
  workers: ReadonlyArray<ThreadSummary>,
  step: HistoryStep,
) =>
  draft.sending
    ? undefined
    : historyStep(draft, () => promptEntries(thread.timeline, workers), step)

export const movedRecall = (recall: PromptRecall | null, caret: Caret) =>
  recall === null ? null : { ...recall, caret }
