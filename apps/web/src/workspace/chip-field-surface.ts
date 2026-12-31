import {
  fieldPieces,
  offsetBeforeChild,
  offsetInText,
  pointAt,
  spacer,
} from './chip-field-layout.ts'
import type { Piece } from './chip-field-layout.ts'
import type { Chip, ChipText, Selection, TextRange } from './chip-text.ts'

export type ChipNodes<T> = {
  readonly make: (target: T, label: string) => HTMLElement
  readonly release: (node: HTMLElement) => void
}

type FieldSurface<T> = {
  readonly paint: (value: ChipText<T>) => void
  readonly place: (selection: Selection, reveal?: boolean) => void
  readonly mark: (selection: Selection) => void
  readonly targetRange: (event: InputEvent) => TextRange | undefined
  readonly offsetAt: (x: number, y: number) => number | undefined
  readonly readSelection: () => Selection | undefined
  readonly read: () => ChipText<T>
  readonly release: () => void
}

type Painted<T> = { readonly target: T; readonly label: string; readonly start: number }

type Reading<T> = { text: string; readonly mentions: Array<Chip<T>> }

const isBlock = (node: Node) => node.nodeName === 'DIV' || node.nodeName === 'P'

export const ordered = (anchor: number, focus: number): Selection => ({
  start: Math.min(anchor, focus),
  end: Math.max(anchor, focus),
  direction: focus < anchor ? 'backward' : focus > anchor ? 'forward' : 'none',
})

export const fieldSurface = <T>(node: HTMLElement, chips: ChipNodes<T>): FieldSurface<T> => {
  const document = node.ownerDocument
  const chipNodes = new Map<T, HTMLElement>()
  const painted = new WeakMap<Node, Painted<T>>()
  const spacers = new WeakSet<Node>()
  let pieces: ReadonlyArray<Piece<T>> = []
  let length = 0

  const chipNode = (target: T, label: string, live: Set<T>) => {
    const cached = live.has(target) ? undefined : chipNodes.get(target)
    const element = cached ?? chips.make(target, label)

    if (!live.has(target)) {
      chipNodes.set(target, element)
    }

    live.add(target)

    element.contentEditable = 'false'

    return element
  }

  const pieceNode = (value: ChipText<T>, piece: Piece<T>, live: Set<T>) => {
    if (piece._tag === 'Link') {
      const link = document.createElement('span')

      link.className = 'composer-link'

      link.textContent = piece.data

      return link
    }

    if (piece._tag !== 'Chip') {
      const text = document.createTextNode(piece.data)

      if (piece._tag === 'Spacer') {
        spacers.add(text)
      }

      return text
    }

    const label = value.text.slice(piece.chip.start, piece.chip.end)
    const element = chipNode(piece.chip.target, label, live)

    painted.set(element, { target: piece.chip.target, label, start: piece.chip.start })

    return element
  }

  const releaseChips = (live: Set<T>) => {
    for (const [target, element] of chipNodes) {
      if (!live.has(target)) {
        chipNodes.delete(target)

        chips.release(element)
      }
    }
  }

  const domPoint = (offset: number): readonly [Node, number] => {
    const point = pointAt(pieces, offset)

    if (point._tag === 'BeforeChild') {
      return [node, point.child]
    }

    const child = node.childNodes[point.piece]

    return [child?.firstChild ?? child ?? node, point.offset]
  }

  const mark = (selection: Selection) => {
    for (const element of node.children) {
      const chip = painted.get(element)

      const covered =
        chip !== undefined &&
        selection.start < selection.end &&
        selection.start <= chip.start &&
        chip.start + chip.label.length <= selection.end

      element.toggleAttribute('data-selected', covered)
    }
  }

  const caretRect = (target: Node, offset: number) => {
    const range = document.createRange()

    range.setStart(target, offset)

    if (target.textContent?.[offset] === '\n') {
      range.setEnd(target, offset + 1)
    }

    const rect = [...range.getClientRects()].at(-1)

    if (rect !== undefined || target.nextSibling === null) {
      return rect
    }

    range.selectNode(target.nextSibling)

    return range.getBoundingClientRect()
  }

  const revealCaret = (focus: number, target: Node, offset: number) => {
    const { clientHeight, scrollHeight } = node

    if (scrollHeight <= clientHeight) {
      return
    }

    if (focus === length) {
      node.scrollTop = scrollHeight - clientHeight

      return
    }

    const caret = caretRect(target, offset)

    if (caret === undefined) {
      return
    }

    const top = node.getBoundingClientRect().top + node.clientTop
    const bottom = top + clientHeight

    if (caret.top < top) {
      node.scrollTop -= Math.ceil(top - caret.top)
    } else if (caret.bottom > bottom) {
      node.scrollTop += Math.ceil(caret.bottom - bottom)
    }
  }

  const place = (selection: Selection, reveal = true) => {
    const [anchor, focus] =
      selection.direction === 'backward'
        ? [selection.end, selection.start]
        : [selection.start, selection.end]

    const [focusNode, focusOffset] = domPoint(focus)

    if (document.activeElement === node) {
      const [anchorNode, anchorOffset] = domPoint(anchor)

      document.getSelection()?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset)
    }

    mark(selection)

    if (reveal) {
      revealCaret(focus, focusNode, focusOffset)
    }
  }

  const paint = (value: ChipText<T>) => {
    const live = new Set<T>()

    pieces = fieldPieces(value)

    length = value.text.length

    node.replaceChildren(
      ...pieces.map((piece) => pieceNode(value, piece, live)),
      document.createElement('br'),
    )

    releaseChips(live)

    node.toggleAttribute('data-empty', value.text === '')
  }

  const childOf = (target: Node) => {
    let current: Node | null = target

    while (current !== null && current.parentNode !== node) {
      current = current.parentNode
    }

    return current
  }

  const offsetOf = (container: Node | null, offset: number) => {
    if (container === node) {
      return offsetBeforeChild(pieces, offset, length)
    }

    const child = container === null ? null : childOf(container)

    if (child === null) {
      return undefined
    }

    const children: ReadonlyArray<Node> = [...node.childNodes]
    const piece = pieces[children.indexOf(child)]

    if (piece === undefined) {
      return length
    }

    if (piece._tag === 'Link') {
      return offsetInText(piece, container === child && offset > 0 ? piece.data.length : offset)
    }

    return offsetInText(piece, container === child ? offset : 1)
  }

  const targetRange = (event: InputEvent) => {
    const [range] = event.getTargetRanges()
    const start = range && offsetOf(range.startContainer, range.startOffset)
    const end = range && offsetOf(range.endContainer, range.endOffset)

    return start === undefined || end === undefined || start === end
      ? undefined
      : { start: Math.min(start, end), end: Math.max(start, end) }
  }

  const readSelection = () => {
    const selected = document.getSelection()

    if (selected === null || selected.rangeCount === 0 || !node.contains(selected.anchorNode)) {
      return undefined
    }

    const anchor = offsetOf(selected.anchorNode, selected.anchorOffset)
    const focus = offsetOf(selected.focusNode, selected.focusOffset)

    return anchor === undefined || focus === undefined ? undefined : ordered(anchor, focus)
  }

  const offsetAt = (x: number, y: number) => {
    if (typeof document.caretPositionFromPoint === 'function') {
      const position = document.caretPositionFromPoint(x, y)

      return position === null ? undefined : offsetOf(position.offsetNode, position.offset)
    }

    const range =
      typeof document.caretRangeFromPoint === 'function' ? document.caretRangeFromPoint(x, y) : null

    return range === null ? undefined : offsetOf(range.startContainer, range.startOffset)
  }

  const readNode = (child: Node, read: Reading<T>, last: boolean) => {
    const chip = painted.get(child)

    if (chip !== undefined) {
      read.mentions.push({
        start: read.text.length,
        end: read.text.length + chip.label.length,
        target: chip.target,
      })

      read.text += chip.label
    } else if (child.nodeType === Node.TEXT_NODE) {
      const data = child.textContent ?? ''

      read.text += spacers.has(child) ? data.replace(spacer, '') : data
    } else if (child.nodeName === 'BR') {
      read.text += last ? '' : '\n'
    } else {
      readChildren(child, read)
    }
  }

  const readChildren = (parent: Node, read: Reading<T>) => {
    if (isBlock(parent) && read.text !== '' && !read.text.endsWith('\n')) {
      read.text += '\n'
    }

    const children = [...parent.childNodes]
    const closes = parent === node || isBlock(parent)

    children.forEach((child, index) =>
      readNode(child, read, closes && index === children.length - 1),
    )
  }

  const read = () => {
    const reading: Reading<T> = { text: '', mentions: [] }

    readChildren(node, reading)

    return reading
  }

  return {
    paint,
    place,
    mark,
    targetRange,
    offsetAt,
    readSelection,
    read,
    release: () => releaseChips(new Set()),
  }
}
