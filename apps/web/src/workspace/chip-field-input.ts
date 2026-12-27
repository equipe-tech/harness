import { ordered } from './chip-field-surface.ts'
import { caretAt, nextStop } from './chip-text.ts'
import type { ChipText, Selection, TextRange } from './chip-text.ts'

export const deletions = new Map<string, -1 | 1>([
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

export const lineBreaks = new Set(['insertLineBreak', 'insertParagraph'])

export const heldChoice = () => {
  let tabbed = false

  return {
    repeats: ({ key, repeat, shiftKey }: KeyboardEvent) => {
      if (!repeat) {
        tabbed = key === 'Tab'
      }

      return repeat && !shiftKey && (key === 'Enter' || (key === 'Tab' && tabbed))
    },
    left: () => {
      tabbed = false
    },
  }
}

export const isModified = (event: KeyboardEvent) => event.metaKey || event.ctrlKey

export const arrows = new Map<string, -1 | 1>([
  ['ArrowLeft', -1],
  ['ArrowRight', 1],
])

export const lines = (text: string) => text.replaceAll(/\r\n?/gu, '\n')

export const plain = (text: string) => ({ text: lines(text), mentions: [] })

export const filesOf = (transfer: DataTransfer | null) => [...(transfer?.files ?? [])]

export const collapsed = (range: TextRange) => range.start === range.end

const focusOf = ({ start, end, direction }: Selection) => (direction === 'backward' ? start : end)

export const steppedSelection = <T>(
  value: ChipText<T>,
  at: Selection,
  direction: -1 | 1,
  extend: boolean,
): Selection => {
  const next = nextStop(value, focusOf(at), direction)

  if (extend) {
    return ordered(at.direction === 'backward' ? at.end : at.start, next)
  }

  return caretAt(collapsed(at) ? next : direction < 0 ? at.start : at.end)
}

export const touchesChip = <T>(value: ChipText<T>, at: Selection) => {
  const focus = focusOf(at)

  return value.mentions.some(({ start, end }) => start === focus || end === focus)
}

export const deletedRange = <T>(
  value: ChipText<T>,
  inputType: string,
  at: Selection,
  direction: -1 | 1,
  targeted: () => TextRange | undefined,
): TextRange => {
  if (!collapsed(at)) {
    return at
  }

  const step = nextStop(value, at.start, direction)
  const stepped = { start: Math.min(at.start, step), end: Math.max(at.start, step) }

  return characterDeletions.has(inputType) ? stepped : (targeted() ?? stepped)
}
