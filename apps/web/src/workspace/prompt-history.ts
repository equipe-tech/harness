import type { AttachmentId } from '@harness/contracts/input-attachment'
import { writtenReferences } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { caretAt, mappedSelection, withoutChips } from './chip-text.ts'
import type { Chip } from './chip-text.ts'
import { Caret } from './composer-trigger.ts'
import { withInertReferences, withoutTargets } from './demoted-chips.ts'
import { ChipTarget, emptyMessage, sameMessage } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'
import { isUserMessage } from './turns.ts'
import type { Message } from './turns.ts'

export const HistoryStep = Schema.Literals(['Previous', 'Next'])

type HistoryStep = typeof HistoryStep.Type

export const PromptRecall = Schema.Struct({ sequence: Schema.Int, caret: Caret, placed: Caret })

type PromptRecall = typeof PromptRecall.Type

type SentImages = ThreadDraft['images']

type SentChip = Chip<ChipTarget | 'Image' | 'Gone' | 'Written'>

const sentImage = (images: SentImages, id: AttachmentId) => {
  const image = images.find((other) => other._tag === 'Uploaded' && other.attachment.id === id)

  return image && ChipTarget.Image({ key: image.key, file: image.file })
}

const sentChip = (
  { start, end, target }: Mention,
  workers: ReadonlyArray<ThreadSummary>,
  images: SentImages,
): ReadonlyArray<SentChip> => {
  switch (target._tag) {
    case 'Image':
      return [{ start, end, target: sentImage(images, target.attachmentId) ?? 'Image' }]
    case 'File':
      return [{ start, end, target: ChipTarget.File({ path: target.path }) }]
    case 'Skill':
      return [
        { start, end, target: ChipTarget.Skill({ name: target.name, source: target.source }) },
      ]
    case 'Thread':
      return [{ start, end, target: ChipTarget.Thread({ thread: target.thread }) }]
    case 'Group':
      return [{ start, end, target: ChipTarget.Group({ group: target.group }) }]
    case 'Worker': {
      const worker = workers.find(({ id }) => id === target.thread)

      return [
        {
          start,
          end,
          target:
            worker === undefined
              ? 'Gone'
              : ChipTarget.Worker({ thread: worker.id, provider: worker.provider }),
        },
      ]
    }
  }
}

const recallable = (
  text: string,
  mentions: ReadonlyArray<Mention>,
  workers: ReadonlyArray<ThreadSummary>,
  images: SentImages = [],
): MessageDraft => {
  const written = writtenReferences(text, mentions).map(({ start, end }): SentChip => ({
    start,
    end,
    target: 'Written',
  }))

  const chips = [...mentions.flatMap((mention) => sentChip(mention, workers, images)), ...written]
  const sent = { text, mentions: chips.toSorted((first, second) => first.start - second.start) }
  const named = withoutTargets(sent, (target) => target === 'Gone')
  const kept = withInertReferences(withoutChips(named, (target) => target === 'Image'))

  return {
    text: kept.text,
    mentions: kept.mentions.flatMap(({ start, end, target }) =>
      typeof target === 'string' ? [] : [{ start, end, target }],
    ),
  }
}

export const sentMessage = (
  { text, mentions = [] }: Message,
  workers: ReadonlyArray<ThreadSummary>,
  images: SentImages,
) => recallable(text, mentions, workers, images)

type PromptEntry = { readonly sequence: number; readonly message: MessageDraft }

type Prompts = {
  readonly timeline: ThreadDetail['timeline']
  readonly workers: ReadonlyArray<ThreadSummary>
}

const promptAt = ({ timeline, workers }: Prompts, index: number): PromptEntry | undefined => {
  const entry = timeline[index]

  if (entry === undefined || !isUserMessage(entry)) {
    return undefined
  }

  const message = recallable(entry.text, entry.mentions ?? [], workers)

  return /\S/u.test(message.text) ? { sequence: entry.sequence, message } : undefined
}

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

const adjacentPrompt = (
  prompts: Prompts,
  index: number,
  step: HistoryStep,
  message: MessageDraft,
) => {
  const direction = step === 'Previous' ? -1 : 1

  for (let i = index + direction; i >= 0 && i < prompts.timeline.length; i += direction) {
    const entry = promptAt(prompts, i)

    if (entry !== undefined && !sameMessage(entry.message, message)) {
      return entry
    }
  }

  return undefined
}

const firstRecall = (draft: HistoryDraft, prompts: Prompts) => {
  if (draft.message.text !== '' || draft.images.length > 0) {
    return undefined
  }

  const newest = adjacentPrompt(prompts, prompts.timeline.length, 'Previous', draft.message)

  return newest && recalledAt(draft.message, null, newest)
}

const historyStep = (
  draft: HistoryDraft,
  prompts: Prompts,
  step: HistoryStep,
): Recalled | undefined => {
  const { recall, message } = draft

  if (recall === null) {
    return step === 'Previous' ? firstRecall(draft, prompts) : undefined
  }

  const active = prompts.timeline.findLastIndex(
    (entry) => entry.sequence === recall.sequence && isUserMessage(entry),
  )

  const shown = promptAt(prompts, active)

  if (
    shown === undefined ||
    !sameMessage(shown.message, message) ||
    !onEdge(message.text, recall, step)
  ) {
    return undefined
  }

  const next = adjacentPrompt(prompts, active, step, message)

  if (next !== undefined) {
    return recalledAt(message, recall.caret, next)
  }

  return step === 'Next' ? { message: emptyMessage, recall: null } : undefined
}

export const steppedPrompt = (
  draft: HistoryDraft,
  thread: Pick<ThreadDetail, 'timeline'>,
  workers: ReadonlyArray<ThreadSummary>,
  step: HistoryStep,
) => (draft.sending ? undefined : historyStep(draft, { timeline: thread.timeline, workers }, step))
