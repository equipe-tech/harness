import { fieldSurface, ordered } from './chip-field-surface.ts'
import type { ChipNodes } from './chip-field-surface.ts'
import {
  applyEdit,
  caretAt,
  editBetween,
  insertedChips,
  mappedSelection,
  nextStop,
  restoredChips,
  snappedSelection,
} from './chip-text.ts'
import type { ChipLabel, ChipText, Edited, Selection, TextRange } from './chip-text.ts'
import { emptyHistory, recorded, redone, undone } from './edit-history.ts'
import type { EditHistory, EditKind } from './edit-history.ts'

type FieldFlags = { readonly readOnly: boolean; readonly acceptsFiles: boolean }

type FieldCaret = TextRange | null

export type FocusCaret = 'End' | 'Kept'

type FieldOptions<T> = {
  readonly same: (first: ChipText<T>, second: ChipText<T>) => boolean
  readonly chips: ChipNodes<T>
  readonly fileChips: (files: ReadonlyArray<File>) => ReadonlyArray<ChipLabel<T>>
  readonly renewed: (target: T, acceptsFiles: boolean) => T | undefined
  readonly changed: (value: ChipText<T>, caret: FieldCaret) => void
  readonly moved: (caret: FieldCaret) => void
}

type ChipField<T> = {
  readonly receive: (value: ChipText<T>, flags: FieldFlags) => void
  readonly focus: (caret: FocusCaret) => void
  readonly detach: () => void
}

type Snapshot<T> = { readonly value: ChipText<T>; readonly selection: Selection }

type Held<T> = { readonly value: ChipText<T>; readonly wasReadOnly: boolean }

const plain = (text: string) => ({ text: text.replaceAll(/\r\n?/gu, '\n'), mentions: [] })

const filesOf = (transfer: DataTransfer | null) => [...(transfer?.files ?? [])]

const collapsed = (range: TextRange) => range.start === range.end

const deletions = new Map<string, -1 | 1>([
  ['deleteContentBackward', -1],
  ['deleteContentForward', 1],
  ['deleteWordBackward', -1],
  ['deleteWordForward', 1],
  ['deleteSoftLineBackward', -1],
  ['deleteSoftLineForward', 1],
  ['deleteHardLineBackward', -1],
  ['deleteHardLineForward', 1],
  ['deleteEntireSoftLine', -1],
  ['deleteContent', -1],
])

const characterDeletions = new Set(['deleteContentBackward', 'deleteContentForward'])

const lineBreaks = new Set(['insertLineBreak', 'insertParagraph'])

const isModified = (event: KeyboardEvent) => event.metaKey || event.ctrlKey

const sameCaret = (first: FieldCaret | undefined, second: FieldCaret) =>
  first === second ||
  (first !== undefined &&
    first !== null &&
    second !== null &&
    first.start === second.start &&
    first.end === second.end)

const arrows = new Map<string, -1 | 1>([
  ['ArrowLeft', -1],
  ['ArrowRight', 1],
])

export const attachChipField = <T>(
  node: HTMLElement,
  initial: ChipText<T>,
  initialFlags: FieldFlags,
  options: FieldOptions<T>,
): ChipField<T> => {
  const document = node.ownerDocument
  const surface = fieldSurface(node, options.chips)
  let value = initial
  let selection = caretAt(initial.text.length)
  let history: EditHistory<Snapshot<T>> = emptyHistory
  let sent: ReadonlyArray<ChipText<T>> = []
  let composing = false
  let held: Held<T> | undefined
  let flags = initialFlags
  let reported: FieldCaret | undefined

  const observer = new MutationObserver(() => {
    if (!composing) {
      commitRead('Other')
    }
  })

  const paint = (reveal = true) => {
    surface.paint(value)

    surface.place(selection, reveal)

    observer.takeRecords()
  }

  const current = () => surface.readSelection() ?? selection

  const show = (next: Snapshot<T>, reveal = true) => {
    value = next.value

    selection = next.selection

    paint(reveal)
  }

  const caretNow = (): FieldCaret =>
    document.activeElement === node ? { start: selection.start, end: selection.end } : null

  const tell = (caret: FieldCaret) => {
    if (!sameCaret(reported, caret)) {
      reported = caret

      options.moved(caret)
    }
  }

  const report = () => tell(caretNow())

  const emit = () => {
    sent = [...sent, value]

    reported = caretNow()

    options.changed(value, reported)
  }

  const commitEdit = (edited: Edited<T>, kind: EditKind) => {
    if (flags.readOnly || options.same(edited.value, value)) {
      paint()

      return
    }

    history = recorded(history, { value, selection }, kind)

    show({ value: edited.value, selection: caretAt(edited.caret) })

    emit()
  }

  const commit = (range: TextRange, insert: ChipText<T> | undefined, kind: EditKind) =>
    commitEdit(applyEdit(value, range, insert), kind)

  const travel = (step: typeof undone<Snapshot<T>>) => {
    const moved = flags.readOnly ? undefined : step(history, { value, selection })

    if (moved !== undefined) {
      const { state } = moved

      const restored = restoredChips(value, state.value, (target) =>
        options.renewed(target, flags.acceptsFiles),
      )

      history = moved.history

      show({
        value: restored,
        selection:
          restored.text === state.value.text
            ? state.selection
            : mappedSelection(state.value, restored, state.selection),
      })

      emit()
    }
  }

  const commitRead = (kind: EditKind) => {
    const { range, insert } = editBetween(value, surface.read())

    commitEdit(applyEdit(value, range, insert), kind)
  }

  const targetRange = (event: InputEvent): TextRange | undefined => {
    const [range] = event.getTargetRanges()
    const start = range && surface.offsetOf(range.startContainer, range.startOffset)
    const end = range && surface.offsetOf(range.endContainer, range.endOffset)

    return start === undefined || end === undefined || start === end
      ? undefined
      : { start: Math.min(start, end), end: Math.max(start, end) }
  }

  const deletionRange = (event: InputEvent, at: Selection, direction: -1 | 1): TextRange => {
    if (!collapsed(at)) {
      return at
    }

    const step = nextStop(value, at.start, direction)
    const stepped = { start: Math.min(at.start, step), end: Math.max(at.start, step) }

    return characterDeletions.has(event.inputType) ? stepped : (targetRange(event) ?? stepped)
  }

  const inserted = (event: InputEvent, at: Selection) => {
    const text = event.data ?? event.dataTransfer?.getData('text/plain') ?? ''

    if (event.inputType === 'insertReplacementText') {
      commit(targetRange(event) ?? at, plain(text), 'Other')
    } else if (event.inputType === 'insertText') {
      commit(at, plain(text), { typedAt: event.timeStamp })
    } else if (lineBreaks.has(event.inputType)) {
      commit(at, plain('\n'), 'Other')
    }
  }

  const onBeforeInput = (event: InputEvent) => {
    if (event.inputType === 'insertCompositionText') {
      return
    }

    event.preventDefault()

    const direction = deletions.get(event.inputType)

    if (composing) {
      return
    }

    if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
      travel(event.inputType === 'historyUndo' ? undone : redone)
    } else if (direction === undefined) {
      inserted(event, current())
    } else {
      commit(deletionRange(event, current(), direction), undefined, 'Other')
    }
  }

  const moved = (direction: -1 | 1, extend: boolean) => {
    const at = current()
    const anchor = at.direction === 'backward' ? at.end : at.start
    const focus = at.direction === 'backward' ? at.start : at.end

    if (extend) {
      return ordered(anchor, nextStop(value, focus, direction))
    }

    return collapsed(at)
      ? caretAt(nextStop(value, focus, direction))
      : caretAt(direction < 0 ? at.start : at.end)
  }

  const touchesChip = (at: Selection) => {
    const focus = at.direction === 'backward' ? at.start : at.end

    return value.mentions.some(({ start, end }) => start === focus || end === focus)
  }

  const keyCommand = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase()
    const arrow = touchesChip(current()) ? arrows.get(event.key) : undefined

    if (isModified(event) && key === 'z') {
      return () => travel(event.shiftKey ? redone : undone)
    }

    if (event.ctrlKey && key === 'y') {
      return () => travel(redone)
    }

    return arrow === undefined || isModified(event) || event.altKey
      ? undefined
      : () => {
          selection = moved(arrow, event.shiftKey)

          surface.place(selection)

          report()
        }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const command =
      event.defaultPrevented || event.isComposing || composing ? undefined : keyCommand(event)

    if (command !== undefined) {
      event.preventDefault()

      command()
    }
  }

  const onSelectionChange = () => {
    const read = composing || document.activeElement !== node ? undefined : surface.readSelection()

    if (read === undefined) {
      return
    }

    selection = snappedSelection(value, read, selection)

    if (selection.start === read.start && selection.end === read.end) {
      surface.mark(selection)
    } else {
      surface.place(selection)
    }

    report()
  }

  const insertFiles = (files: ReadonlyArray<File>, at: TextRange) => {
    if (flags.acceptsFiles && files.length > 0) {
      commitEdit(insertedChips(value, at, options.fileChips(files)), 'Other')
    }
  }

  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault()

    const text = event.clipboardData?.getData('text/plain') ?? ''

    if (flags.readOnly || composing) {
      return
    }

    if (text === '') {
      insertFiles(filesOf(event.clipboardData), current())
    } else {
      commit(current(), plain(text), 'Other')
    }
  }

  const pointOffset = (x: number, y: number) => {
    if (typeof document.caretPositionFromPoint === 'function') {
      const position = document.caretPositionFromPoint(x, y)

      return position === null ? undefined : surface.offsetOf(position.offsetNode, position.offset)
    }

    const range =
      typeof document.caretRangeFromPoint === 'function' ? document.caretRangeFromPoint(x, y) : null

    return range === null ? undefined : surface.offsetOf(range.startContainer, range.startOffset)
  }

  const dropOffset = (event: DragEvent) =>
    caretAt(pointOffset(event.clientX, event.clientY) ?? value.text.length)

  const onDrop = (event: DragEvent) => {
    event.preventDefault()

    const files = filesOf(event.dataTransfer)
    const text = event.dataTransfer?.getData('text/plain') ?? ''

    if (flags.readOnly || (files.length === 0 && text === '')) {
      return
    }

    const at = dropOffset(event)

    node.focus()

    if (files.length > 0) {
      insertFiles(files, at)
    } else {
      commit(at, plain(text), 'Other')
    }
  }

  const copied = (event: ClipboardEvent, cut: boolean) => {
    const at = current()

    if (collapsed(at)) {
      return
    }

    event.preventDefault()

    event.clipboardData?.setData('text/plain', value.text.slice(at.start, at.end))

    if (cut) {
      commit(at, undefined, 'Other')
    }
  }

  const adopt = (next: ChipText<T>, wasReadOnly: boolean) => {
    const echoed = sent.findIndex((emitted) => options.same(emitted, next))

    if (options.same(next, value) || echoed >= 0) {
      sent = options.same(next, value) ? [] : sent.slice(echoed + 1)

      return
    }

    if (wasReadOnly) {
      history = emptyHistory
    } else if (sent.length === 0) {
      history = recorded(history, { value, selection }, 'Other')
    }

    sent = []

    const reveal = document.activeElement === node || wasReadOnly || value.text === ''

    show({ value: next, selection: mappedSelection(value, next, selection) }, reveal)

    report()
  }

  const onCompositionEnd = (event: CompositionEvent) => {
    const waiting = held

    composing = false

    held = undefined

    const base = value
    const { range, insert } = editBetween(base, surface.read())

    if (waiting !== undefined) {
      adopt(waiting.value, waiting.wasReadOnly)
    }

    const rebased = mappedSelection(base, value, { ...range, direction: 'none' })

    commit(rebased, insert, { typedAt: event.timeStamp })
  }

  const listening = new AbortController()
  const { signal } = listening

  node.addEventListener('beforeinput', onBeforeInput, { signal })

  node.addEventListener('keydown', onKeyDown, { signal })

  node.addEventListener('paste', onPaste, { signal })

  node.addEventListener('drop', onDrop, { signal })

  node.addEventListener('dragover', (event) => event.preventDefault(), { signal })

  node.addEventListener('dragstart', (event) => event.preventDefault(), { signal })

  node.addEventListener('copy', (event) => copied(event, false), { signal })

  node.addEventListener('cut', (event) => copied(event, !flags.readOnly), { signal })

  node.addEventListener('compositionstart', () => (composing = true), { signal })

  node.addEventListener('compositionend', onCompositionEnd, { signal })

  node.addEventListener('focus', report, { signal })

  node.addEventListener('blur', () => tell(null), { signal })

  document.addEventListener('selectionchange', onSelectionChange, { signal })

  paint()

  report()

  observer.observe(node, { childList: true, characterData: true, subtree: true })

  return {
    receive: (next, nextFlags) => {
      const wasReadOnly = flags.readOnly

      flags = nextFlags

      if (composing) {
        held = { value: next, wasReadOnly: wasReadOnly || held?.wasReadOnly === true }
      } else {
        adopt(next, wasReadOnly)
      }
    },
    focus: (caret) => {
      selection = caret === 'End' ? caretAt(value.text.length) : selection

      node.focus({ preventScroll: true })

      surface.place(selection)

      report()
    },
    detach: () => {
      observer.disconnect()

      listening.abort()

      surface.release()
    },
  }
}
