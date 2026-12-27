import { threadInputLength } from '@harness/contracts/workspace-rpc'
import { Equal } from 'effect'

import {
  arrows,
  collapsed,
  deletedRange,
  deletions,
  heldChoice,
  isModified,
  filesOf,
  lineBreaks,
  lines,
  plain,
} from './chip-field-input.ts'
import { fieldSurface, ordered } from './chip-field-surface.ts'
import type { ChipNodes } from './chip-field-surface.ts'
import {
  applyEdit,
  caretAt,
  editBetween,
  mappedSelection,
  nextStop,
  restoredChips,
  slicedChips,
  snappedSelection,
} from './chip-text.ts'
import type { ChipText, Edited, Selection, TextRange } from './chip-text.ts'
import { redone, scopedHistory, undone } from './edit-history.ts'
import type { EditKind } from './edit-history.ts'

type FieldFlags = { readonly readOnly: boolean; readonly acceptsFiles: boolean }

type FieldCaret = TextRange | null

export type FocusCaret = 'End' | 'Kept'

type FieldOptions<T, R> = {
  readonly zone: HTMLElement
  readonly same: (first: ChipText<T>, second: ChipText<T>) => boolean
  readonly chips: ChipNodes<T>
  readonly fileEdit: (
    value: ChipText<T>,
    at: TextRange,
    files: ReadonlyArray<File>,
  ) => { edited: Edited<T>; rejected: ReadonlyArray<R> }
  readonly pasted: (
    text: string,
    around: { readonly before: string; readonly after: string },
  ) => ChipText<T>
  readonly tooLong: R
  readonly historyScope: () => string | undefined
  readonly copied: (value: ChipText<T>) => string
  readonly renewed: (target: T, acceptsFiles: boolean) => T | undefined
  readonly changed: (value: ChipText<T>, caret: FieldCaret, rejected: ReadonlyArray<R>) => void
  readonly moved: (caret: FieldCaret) => void
}

type ChipField<T> = {
  readonly receive: (value: ChipText<T>, flags: FieldFlags) => void
  readonly focus: (caret: FocusCaret) => void
  readonly detach: () => void
}

type Snapshot<T> = { readonly value: ChipText<T>; readonly selection: Selection }

type Held<T> = { readonly value: ChipText<T>; readonly wasReadOnly: boolean }

export const attachChipField = <T, R>(
  node: HTMLElement,
  initial: ChipText<T>,
  initialFlags: FieldFlags,
  options: FieldOptions<T, R>,
): ChipField<T> => {
  const document = node.ownerDocument
  const surface = fieldSurface(node, options.chips)
  let value = initial
  let selection = caretAt(initial.text.length)
  const history = scopedHistory<Snapshot<T>>(options.historyScope)
  let sent: ReadonlyArray<ChipText<T>> = []
  let composing = false
  let held: Held<T> | undefined
  const choice = heldChoice()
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
    if (!Equal.equals(reported, caret)) {
      reported = caret

      options.moved(caret)
    }
  }

  const report = () => tell(caretNow())

  const emit = (rejected: ReadonlyArray<R> = []) => {
    sent = [...sent, value]

    reported = caretNow()

    options.changed(value, reported, rejected)
  }

  const commitEdit = (edited: Edited<T>, kind: EditKind, rejected: ReadonlyArray<R> = []) => {
    if (flags.readOnly || options.same(edited.value, value)) {
      paint()

      if (rejected.length > 0) {
        options.changed(value, caretNow(), rejected)
      }

      return
    }

    history.record({ value, selection }, kind)

    show({ value: edited.value, selection: caretAt(edited.caret) })

    emit(rejected)
  }

  const commit = (range: TextRange, insert: ChipText<T> | undefined, kind: EditKind) =>
    commitEdit(applyEdit(value, range, insert), kind)

  const commitPaste = (text: string, at: TextRange) => {
    const insert = options.pasted(lines(text), {
      before: value.text.slice(0, at.start),
      after: value.text.slice(at.end),
    })

    const edited = applyEdit(value, at, insert)
    const short = edited.cut && edited.value.text.length < threadInputLength

    commitEdit(edited, 'Other', short ? [options.tooLong] : [])
  }

  const travel = (step: typeof undone<Snapshot<T>>) => {
    const state = flags.readOnly ? undefined : history.travel(step, { value, selection })

    if (state !== undefined) {
      const restored = restoredChips(value, state.value, (target) =>
        options.renewed(target, flags.acceptsFiles),
      )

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

  const inserted = (event: InputEvent, at: Selection) => {
    const text = event.data ?? event.dataTransfer?.getData('text/plain') ?? ''

    if (event.inputType === 'insertReplacementText') {
      commit(surface.targetRange(event) ?? at, plain(text), 'Other')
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
      commit(
        deletedRange(value, event.inputType, current(), direction, () =>
          surface.targetRange(event),
        ),
        undefined,
        'Other',
      )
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
    if (choice.repeats(event) && !event.isComposing && !composing) {
      event.preventDefault()

      return
    }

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
      const { edited, rejected } = options.fileEdit(value, at, files)

      commitEdit(edited, 'Other', rejected)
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
      commitPaste(text, current())
    }
  }

  const dropFiles = (files: ReadonlyArray<File>) => {
    const at = caretAt(selection.direction === 'backward' ? selection.start : selection.end)

    if (flags.acceptsFiles) {
      node.focus({ preventScroll: true })

      insertFiles(files, at)
    }
  }

  const dropText = (event: DragEvent) => {
    const text = event.dataTransfer?.getData('text/plain') ?? ''

    if (text !== '') {
      const at = caretAt(surface.offsetAt(event.clientX, event.clientY) ?? value.text.length)

      node.focus({ preventScroll: true })

      commitPaste(text, at)
    }
  }

  const onDrop = (event: DragEvent) => {
    const files = filesOf(event.dataTransfer)
    const inField = event.composedPath().includes(node)

    if (files.length > 0 || inField) {
      event.preventDefault()
    }

    if (flags.readOnly) {
      return
    }

    if (files.length > 0) {
      dropFiles(files)
    } else if (inField) {
      dropText(event)
    }
  }

  const copied = (event: ClipboardEvent, cut: boolean) => {
    const at = current()

    if (collapsed(at)) {
      return
    }

    event.preventDefault()

    event.clipboardData?.setData('text/plain', options.copied(slicedChips(value, at)))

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
      history.clear()
    } else if (!history.left() && sent.length === 0) {
      history.record({ value, selection }, 'Other')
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

  options.zone.addEventListener('drop', onDrop, { signal })

  node.addEventListener('dragover', (event) => event.preventDefault(), { signal })

  node.addEventListener('dragstart', (event) => event.preventDefault(), { signal })

  node.addEventListener('copy', (event) => copied(event, false), { signal })

  node.addEventListener('cut', (event) => copied(event, !flags.readOnly), { signal })

  node.addEventListener('compositionstart', () => (composing = true), { signal })

  node.addEventListener('compositionend', onCompositionEnd, { signal })

  node.addEventListener('focus', report, { signal })

  node.addEventListener('blur', () => tell(null), { signal })

  node.addEventListener('blur', choice.left, { signal })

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
