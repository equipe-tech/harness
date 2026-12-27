import { ThreadId } from '@harness/contracts/ids'
import { threadReference } from '@harness/contracts/mention'
import { ProviderName } from '@harness/contracts/provider-account'
import { Option, Schema } from 'effect'

import { applyEdit, insertedChips } from './chip-text.ts'
import type { ChipLabel, Edited, TextRange } from './chip-text.ts'
import { withInertReferences } from './demoted-chips.ts'
import { fileChip } from './file-mentions.ts'
import { isGitHubUrl } from './github-links.ts'
import { mentionedThread } from './mention-catalog.ts'
import type { MentionScope } from './mention-catalog.ts'
import type { ChipTarget, MessageDraft } from './message-draft.ts'
import { threadMention } from './reference-text.ts'
import { threadLinkTarget } from './thread-reference-links.ts'
import { workerChip } from './worker-mentions.ts'

const DraggedReference = Schema.TaggedUnion({
  Thread: { id: ThreadId },
  Worker: { id: ThreadId, coordinator: ThreadId, title: Schema.String, provider: ProviderName },
  File: { path: Schema.NonEmptyString },
  Path: { path: Schema.NonEmptyString },
  Link: { url: Schema.NonEmptyString },
})

export type DraggedReference = typeof DraggedReference.Type

const ReferenceJson = Schema.fromJsonString(DraggedReference)
const encodeReference = Schema.encodeSync(ReferenceJson)
const decodeReference = Schema.decodeUnknownOption(ReferenceJson)

export const referenceTransfer = 'application/x-harness-reference'

const attribute = 'data-drag-reference'

export const draggedReference = (reference: DraggedReference) => ({
  draggable: 'true' as const,
  [attribute]: encodeReference(reference),
})

const linkedReference = (href: string): DraggedReference | undefined => {
  const thread = threadLinkTarget(href)

  if (thread !== undefined) {
    return { _tag: 'Thread', id: thread }
  }

  return isGitHubUrl(href) ? { _tag: 'Link', url: href } : undefined
}

const referenceOf = (element: Element) => {
  const written = element.getAttribute(attribute)

  return written === null
    ? linkedReference(element.getAttribute('href') ?? '')
    : Option.getOrUndefined(decodeReference(written))
}

export const isElement = (target: EventTarget | null): target is Element =>
  target !== null && 'closest' in target

const relativePath = (path: string, project: string | undefined) => {
  const inside =
    project !== undefined && path.startsWith(`${project}/`) ? path.slice(project.length + 1) : path

  const relative = inside.replace(/^(?:\.\/)+/u, '')

  return relative === '' || relative.startsWith('/') || relative.split('/').includes('..')
    ? undefined
    : relative
}

const threadChip = (id: ThreadId, scope: MentionScope | undefined) => {
  const thread = scope && mentionedThread(scope, id)

  return thread ? threadMention(thread) : threadReference(id)
}

const pathText = (path: string) => `\`${withInertReferences({ text: path, mentions: [] }).text}\``

const pathChip = (path: string, scope: MentionScope | undefined) => {
  const relative = relativePath(path, scope?.project)

  return relative === undefined ? pathText(path) : fileChip(relative)
}

const referenceChip = (
  reference: DraggedReference,
  scope: MentionScope | undefined,
): ChipLabel<ChipTarget> | string => {
  switch (reference._tag) {
    case 'Thread':
      return threadChip(reference.id, scope)
    case 'Worker':
      return scope?.from === reference.coordinator
        ? workerChip(reference)
        : threadReference(reference.id)
    case 'File':
      return pathChip(reference.path, scope)
    case 'Path':
      return pathText(reference.path)
    case 'Link':
      return reference.url.replaceAll('[', '%5B')
  }
}

const spaced = ({ text }: MessageDraft, { start, end }: TextRange, inserted: string) => {
  const before = start === 0 || /\s$/u.test(text.slice(0, start)) ? '' : ' '
  const after = /^\s/u.test(text.slice(end)) ? '' : ' '

  return `${before}${inserted}${after}`
}

export const droppedReference = (
  message: MessageDraft,
  at: TextRange,
  reference: DraggedReference,
  scope: MentionScope | undefined,
): Edited<ChipTarget> => {
  const chip = referenceChip(reference, scope)

  const edited =
    typeof chip === 'string'
      ? applyEdit(message, at, { text: spaced(message, at, chip), mentions: [] })
      : insertedChips(message, at, [chip])

  return edited.cut || edited.value === message
    ? { value: message, caret: at.end, cut: true }
    : edited
}

type DropTarget = {
  readonly zone: HTMLElement
  readonly accepts: () => boolean
  readonly dropped: (reference: DraggedReference) => void
}

const startDrag = (event: DragEvent) => {
  const { target, dataTransfer, defaultPrevented } = event

  const claimed = defaultPrevented || dataTransfer?.types.includes(referenceTransfer)

  const source = claimed || !isElement(target) ? null : target.closest(`[${attribute}], a[href]`)

  const reference = source === null ? undefined : referenceOf(source)

  if (reference !== undefined && dataTransfer !== null) {
    dataTransfer.effectAllowed = dataTransfer.effectAllowed === 'move' ? 'copyMove' : 'copyLink'

    dataTransfer.setData(referenceTransfer, encodeReference(reference))
  }
}

export const attachReferenceDrag = ({ zone, accepts, dropped }: DropTarget) => {
  const document = zone.ownerDocument
  const listening = new AbortController()
  const { signal } = listening

  const carries = ({ dataTransfer }: DragEvent) =>
    accepts() && dataTransfer?.types.includes(referenceTransfer) === true

  const highlight = (over: boolean) => zone.toggleAttribute('data-reference-over', over)

  const over = (event: DragEvent) => {
    if (carries(event) && event.dataTransfer !== null) {
      event.preventDefault()

      event.dataTransfer.dropEffect = 'copy'

      highlight(true)
    }
  }

  const leave = ({ relatedTarget }: DragEvent) => {
    if (!isElement(relatedTarget) || !zone.contains(relatedTarget)) {
      highlight(false)
    }
  }

  const drop = (event: DragEvent) => {
    highlight(false)

    if (!carries(event)) {
      return
    }

    event.preventDefault()

    event.stopImmediatePropagation()

    const reference = decodeReference(event.dataTransfer?.getData(referenceTransfer))

    if (Option.isSome(reference)) {
      dropped(reference.value)
    }
  }

  document.addEventListener('dragstart', startDrag, { signal })

  document.addEventListener('dragend', () => highlight(false), { signal })

  zone.addEventListener('dragover', over, { signal })

  zone.addEventListener('dragleave', leave, { signal })

  zone.addEventListener('drop', drop, { capture: true, signal })

  return () => {
    listening.abort()

    highlight(false)
  }
}
