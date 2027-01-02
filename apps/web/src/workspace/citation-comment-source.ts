import type { AssistantCitation } from '@harness/contracts/assistant-citation'

import { paintHighlight } from './citation-highlight.ts'
import { citedRange, citedSource, replyIn } from './citation-selection.ts'
import { readableBox } from './passage-place.ts'
import type { Box } from './selection-placement.ts'

export type CommentSource = {
  readonly source: HTMLElement
  readonly range: Range
  readonly timeline: HTMLElement
  readonly clickedAt?: { readonly x: number; readonly y: number }
}

type TrackedComment = {
  readonly document: Document
  readonly citation: AssistantCitation | undefined
  readonly passage: CommentSource | undefined
  readonly moved: () => void
  readonly signal: AbortSignal
}

const commentHighlight = 'harness-citation-comment'

const passageBox = ({ source, range, clickedAt }: CommentSource): Box => {
  const bounds = source.getBoundingClientRect()

  if (clickedAt !== undefined) {
    const left = bounds.left + clickedAt.x
    const top = bounds.top + clickedAt.y

    return { left, top, right: left, bottom: top }
  }

  const rect = [...range.getClientRects()].at(-1) ?? range.getBoundingClientRect()
  const left = Math.min(Math.max(rect.left, bounds.left), bounds.right)

  return {
    left,
    top: rect.top,
    right: Math.max(Math.min(rect.right, bounds.right), left),
    bottom: rect.bottom,
  }
}

const touches = (box: Box, view: Box) =>
  box.bottom > view.top && box.top < view.bottom && box.right > view.left && box.left < view.right

const nowhere = { quote: undefined, timeline: undefined, passage: undefined }

const trackPassage = ({
  document,
  citation,
  passage,
  moved,
  signal,
}: TrackedComment & { readonly citation: AssistantCitation }) => {
  let attached = passage
  let current = passage ?? citedSource(document, citation)
  let clear: (() => void) | undefined
  const resizes = new ResizeObserver(moved)

  const hold = (next: CommentSource | undefined) => {
    clear?.()

    resizes.disconnect()

    current = next

    clear = next && paintHighlight(document, commentHighlight, next.range)

    for (const element of next ? [next.source, next.timeline, ...next.timeline.children] : []) {
      resizes.observe(element)
    }
  }

  const repaired = (held: CommentSource) => {
    const range =
      replyIn(held.timeline, citation.reply) === held.source
        ? citedRange(held.source, citation)
        : null

    return range ? { ...held, range } : undefined
  }

  const changed = (records: ReadonlyArray<MutationRecord>) => {
    const held = current

    if (
      held?.source.isConnected &&
      !held.range.collapsed &&
      !records.some(({ target }) => held.source.contains(target))
    ) {
      return
    }

    const next = held && repaired(held)

    if (next === undefined) {
      attached = undefined
    } else if (attached !== undefined) {
      attached = next
    }

    hold(next ?? citedSource(document, citation))

    moved()
  }

  const timeline =
    current?.timeline ??
    [...document.querySelectorAll<HTMLElement>('.timeline')].find(
      ({ dataset }) => dataset['thread'] === citation.thread,
    )

  const observer = new MutationObserver(changed)

  if (timeline !== undefined) {
    observer.observe(timeline, { childList: true, subtree: true, characterData: true })
  }

  hold(current)

  signal.addEventListener('abort', () => {
    observer.disconnect()

    resizes.disconnect()

    clear?.()
  })

  return () => {
    const view = current && readableBox(current.timeline)
    const box = attached && passageBox(attached)

    return {
      quote: current?.range.getBoundingClientRect(),
      timeline: view,
      passage: attached && box && view && touches(box, view) ? { ...attached, box } : undefined,
    }
  }
}

export const trackCommentSource = ({ citation, ...tracked }: TrackedComment) =>
  citation === undefined ? () => nowhere : trackPassage({ ...tracked, citation })
