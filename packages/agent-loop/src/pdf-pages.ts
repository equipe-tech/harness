type Scan = {
  readonly bytes: Buffer
  at: number
  previous: string
  pages: number
  count: number
  catalog: boolean
  pageTree: boolean
}

const sizeLimit = 20 * 1024 * 1024
const tokenLimit = 64

const character = {
  newline: 10,
  carriageReturn: 13,
  space: 32,
  comment: 37,
  open: 40,
  close: 41,
  name: 47,
  less: 60,
  greater: 62,
  list: 91,
  escape: 92,
}

const delimiters = new Set(Buffer.from('()<>[]{}/%'))

const isDelimiter = (byte: number) => byte <= character.space || delimiters.has(byte)

const uncountable = new Set(['/ObjStm', '/XRef', '/Encrypt', '/Prev'])

const afterComment = (bytes: Buffer, start: number) => {
  let at = start

  while (
    at < bytes.length &&
    bytes[at] !== character.newline &&
    bytes[at] !== character.carriageReturn
  ) {
    at += 1
  }

  return at
}

const afterText = (bytes: Buffer, start: number) => {
  let depth = 1
  let at = start + 1

  while (at < bytes.length && depth > 0) {
    const byte = bytes[at]

    if (byte === character.open) {
      depth += 1
    } else if (byte === character.close) {
      depth -= 1
    }

    at += byte === character.escape ? 2 : 1
  }

  return depth === 0 ? at : undefined
}

const afterBytes = (bytes: Buffer, mark: string | number, start: number) => {
  const found = bytes.indexOf(mark, start)

  return found < 0 ? undefined : found + (typeof mark === 'string' ? mark.length : 1)
}

const afterSpace = (bytes: Buffer, start: number) => {
  let at = start

  while (at < bytes.length) {
    const byte = bytes[at] ?? 0

    if (byte === character.comment) {
      at = afterComment(bytes, at)
    } else if (byte <= character.space) {
      at += 1
    } else {
      break
    }
  }

  return at
}

const jump = (scan: Scan, to: number | undefined) => {
  if (to === undefined) {
    return false
  }

  scan.at = to

  scan.previous = ''

  return true
}

const readsCount = (scan: Scan, token: string) => {
  const next = scan.bytes[afterSpace(scan.bytes, scan.at)]

  if (!/^[1-9]\d{0,8}$/u.test(token) || (next !== undefined && !isDelimiter(next))) {
    return false
  }

  scan.count = Math.max(scan.count, Number(token))

  return true
}

const readsType = (scan: Scan, token: string) => {
  scan.pages += token === '/Page' ? 1 : 0

  scan.catalog ||= token === '/Catalog'

  scan.pageTree ||= token === '/Pages'

  return true
}

const readsToken = (scan: Scan) => {
  const { bytes, at: start } = scan

  scan.at += 1

  while (scan.at < bytes.length && !isDelimiter(bytes[scan.at] ?? 0)) {
    scan.at += 1
  }

  const token = bytes.toString('latin1', start, Math.min(scan.at, start + tokenLimit + 1))

  if (token.length > tokenLimit || token.includes('#') || uncountable.has(token)) {
    return false
  }

  if (token === 'stream') {
    return jump(scan, afterBytes(bytes, 'endstream', scan.at))
  }

  const { previous } = scan

  scan.previous = token

  if (previous === '/Type') {
    return readsType(scan, token)
  }

  return previous !== '/Count' || readsCount(scan, token)
}

const expected = new Map([
  ['/Type', character.name],
  ['/Kids', character.list],
])

const readsNext = (scan: Scan) => {
  const { bytes, at, previous } = scan
  const byte = bytes[at] ?? 0
  const required = expected.get(previous)

  if (required !== undefined && byte !== required) {
    return false
  }

  if (previous === '/Kids') {
    scan.previous = ''
  }

  if (byte === character.open) {
    return jump(scan, afterText(bytes, at))
  }

  if (byte === character.less) {
    return jump(
      scan,
      bytes[at + 1] === character.less ? at + 2 : afterBytes(bytes, character.greater, at + 1),
    )
  }

  if (isDelimiter(byte) && byte !== character.name) {
    scan.at += 1

    return true
  }

  return readsToken(scan)
}

export const pdfPages = (content: Uint8Array) => {
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength)

  if (
    bytes.length > sizeLimit ||
    bytes.toString('latin1', 0, 5) !== '%PDF-' ||
    !bytes.subarray(-1024).includes('%%EOF')
  ) {
    return undefined
  }

  const scan: Scan = {
    bytes,
    at: afterSpace(bytes, 0),
    previous: '',
    pages: 0,
    count: 0,
    catalog: false,
    pageTree: false,
  }

  while (scan.at < bytes.length) {
    if (!readsNext(scan)) {
      return undefined
    }

    scan.at = afterSpace(bytes, scan.at)
  }

  return scan.catalog && scan.pageTree && scan.pages > 0 && scan.count === scan.pages
    ? scan.pages
    : undefined
}
