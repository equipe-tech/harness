import type { Chip, ChipText } from './chip-text.ts'

export const spacer = '\u200B'

export type Piece<T> =
  | {
      readonly _tag: 'Text'
      readonly data: string
      readonly start: number
      readonly spacer: boolean
    }
  | { readonly _tag: 'Chip'; readonly chip: Chip<T> }

export type FieldPoint =
  | { readonly _tag: 'InText'; readonly piece: number; readonly offset: number }
  | { readonly _tag: 'BeforeChild'; readonly child: number }

const textPiece = <T>(data: string, start: number): Piece<T> =>
  data === ''
    ? { _tag: 'Text', data: spacer, start, spacer: true }
    : { _tag: 'Text', data, start, spacer: false }

export const fieldPieces = <T>(value: ChipText<T>): ReadonlyArray<Piece<T>> => {
  const pieces: Array<Piece<T>> = []
  let at = 0

  for (const chip of value.mentions) {
    pieces.push(textPiece(value.text.slice(at, chip.start), at), { _tag: 'Chip', chip })

    at = chip.end
  }

  const tail = value.text.slice(at)

  return tail === '' && value.mentions.length === 0 ? pieces : [...pieces, textPiece(tail, at)]
}

const pieceStart = <T>(piece: Piece<T>) => (piece._tag === 'Text' ? piece.start : piece.chip.start)

export const offsetBeforeChild = <T>(
  pieces: ReadonlyArray<Piece<T>>,
  child: number,
  length: number,
) => {
  const piece = pieces[child]

  return piece === undefined ? length : pieceStart(piece)
}

export const offsetInText = <T>(piece: Piece<T>, offset: number) => {
  if (piece._tag === 'Chip') {
    return offset === 0 ? piece.chip.start : piece.chip.end
  }

  return piece.spacer ? piece.start : piece.start + Math.min(offset, piece.data.length)
}

export const pointAt = <T>(
  pieces: ReadonlyArray<Piece<T>>,
  offset: number,
  affinity: 'before' | 'after',
): FieldPoint => {
  for (const [index, piece] of pieces.entries()) {
    if (piece._tag === 'Text' && piece.spacer && offset === piece.start) {
      return { _tag: 'InText', piece: index, offset: affinity === 'after' ? 1 : 0 }
    }

    if (
      piece._tag === 'Text' &&
      !piece.spacer &&
      offset >= piece.start &&
      offset <= piece.start + piece.data.length
    ) {
      return { _tag: 'InText', piece: index, offset: offset - piece.start }
    }
  }

  return { _tag: 'BeforeChild', child: pieces.length }
}
