import type { Chip, ChipText } from './chip-text.ts'
import { messageUrls } from './web-links.ts'

export const spacer = '\u200B'

type TextPiece = {
  readonly _tag: 'Text' | 'Link' | 'Spacer'
  readonly data: string
  readonly start: number
}

export type Piece<T> = TextPiece | { readonly _tag: 'Chip'; readonly chip: Chip<T> }

type FieldPoint =
  | { readonly _tag: 'InText'; readonly piece: number; readonly offset: number }
  | { readonly _tag: 'BeforeChild'; readonly child: number }

function* textPieces(
  data: string,
  start: number,
  context: 'Draft' | 'Prose' = 'Prose',
): Generator<TextPiece> {
  if (data === '') {
    yield { _tag: 'Spacer', data: spacer, start }

    return
  }

  let at = 0

  for (const { start: index, url } of messageUrls(data, context)) {
    if (index > at) {
      yield { _tag: 'Text', data: data.slice(at, index), start: start + at }
    }

    yield { _tag: 'Link', data: url, start: start + index }

    at = index + url.length
  }

  if (at < data.length) {
    yield { _tag: 'Text', data: data.slice(at), start: start + at }
  }
}

export const fieldPieces = <T>(value: ChipText<T>): ReadonlyArray<Piece<T>> => {
  const pieces: Array<Piece<T>> = []
  let at = 0

  for (const chip of value.mentions) {
    pieces.push(...textPieces(value.text.slice(at, chip.start), at), { _tag: 'Chip', chip })

    at = chip.end
  }

  const tail = value.text.slice(at)

  if (tail !== '' || value.mentions.length > 0) {
    pieces.push(...textPieces(tail, at, value.mentions.length === 0 ? 'Draft' : 'Prose'))
  }

  return pieces
}

const pieceStart = <T>(piece: Piece<T>) => (piece._tag === 'Chip' ? piece.chip.start : piece.start)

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

  return piece._tag === 'Spacer' ? piece.start : piece.start + Math.min(offset, piece.data.length)
}

export const pointAt = <T>(pieces: ReadonlyArray<Piece<T>>, offset: number): FieldPoint => {
  for (const [index, piece] of pieces.entries()) {
    if (piece._tag === 'Spacer' && offset === piece.start) {
      return { _tag: 'InText', piece: index, offset: 1 }
    }

    if (
      (piece._tag === 'Text' || piece._tag === 'Link') &&
      offset >= piece.start &&
      offset <= piece.start + piece.data.length
    ) {
      return { _tag: 'InText', piece: index, offset: offset - piece.start }
    }
  }

  return { _tag: 'BeforeChild', child: pieces.length }
}
