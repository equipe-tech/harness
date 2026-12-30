import { quotedText } from '@harness/contracts/quoted-text'

type QuotedPart = { readonly lead: string; readonly text: string }

export type QuotedRecord = {
  readonly name: string
  readonly parts: ReadonlyArray<QuotedPart>
}

const render = (lead: string, text: string) => (text ? lead + quotedText(text) : lead)

export const recordText = ({ parts }: QuotedRecord) =>
  parts.map(({ lead, text }) => render(lead, text)).join('')

const textUnits = (text: string) =>
  Array.from(text, (character) => quotedText(character).slice(1, -1))

export const recordUnits = ({ parts }: QuotedRecord) =>
  parts.flatMap(({ lead, text }) => [...Array.from(lead), ...textUnits(text)])

export const recordPart = ({ name, parts }: QuotedRecord, start: number, end: number) => {
  const cut = (units: ReadonlyArray<string>, offset: number) =>
    units.slice(Math.max(0, start - offset), Math.max(0, end - offset)).join('')

  const shown: Array<string> = []
  let offset = 0

  for (const part of parts) {
    const lead = Array.from(part.lead)
    const text = Array.from(part.text)
    const body = offset + lead.length

    shown.push(render(cut(lead, offset), cut(text, body)))

    offset = body + text.length
  }

  return [
    start > 0 ? `Part of a ${name}: ` : '',
    ...shown,
    end < offset ? ` [${name} continues]` : '',
  ].join('')
}

export const encodedLength = (text: string) => JSON.stringify(text).length - 2

const unitsWithin = (units: ReadonlyArray<string>, size: number) => {
  let used = 0

  const end = units.findIndex((unit) => {
    used += encodedLength(unit)

    return used > size
  })

  return end === -1 ? units.length : end
}

const snippetStart = ({ parts }: QuotedRecord, from: number) => {
  let offset = 0
  let position = 0

  for (const { lead, text } of parts) {
    position += lead.length

    if (from < position) {
      return offset
    }

    offset += Array.from(lead).length

    if (!text) {
      continue
    }

    position += 1

    for (const unit of textUnits(text)) {
      position += unit.length

      if (from < position) {
        return offset
      }

      offset += 1
    }

    position += 1
  }

  return offset
}

export const recordSnippet = (record: QuotedRecord, from: number, limit: number) => {
  const start = snippetStart(record, from)
  const units = recordUnits(record)

  return recordPart(record, start, start + unitsWithin(units.slice(start), limit))
}

const quoted = (units: ReadonlyArray<string>) => `"${units.join('')}"`

export const quotedExcerpt = ({ lead, text }: QuotedPart, limit: number) => {
  const full = render(lead, text)

  if (encodedLength(full) <= limit) {
    return full
  }

  const omission = ' [excerpt omitted] '
  const kept = limit - encodedLength(lead + quoted([]) + omission + quoted([]))

  if (kept <= 0) {
    return ''
  }

  const units = textUnits(text)
  const head = unitsWithin(units, Math.ceil(kept * 0.6))
  const tail = unitsWithin(units.toReversed(), Math.floor(kept * 0.4))

  if (head === 0 || tail === 0) {
    return ''
  }

  return lead + quoted(units.slice(0, head)) + omission + quoted(units.slice(units.length - tail))
}
