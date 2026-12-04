export type PatchChunk = {
  readonly context: string | undefined
  readonly before: ReadonlyArray<string>
  readonly after: ReadonlyArray<string>
  readonly unchanged: ReadonlyArray<readonly [before: number, after: number]>
  readonly endOfFile: boolean
}

export type PatchHunk =
  | { readonly kind: 'add'; readonly path: string; readonly contents: string }
  | { readonly kind: 'delete'; readonly path: string }
  | {
      readonly kind: 'update'
      readonly path: string
      readonly moveTo: string | undefined
      readonly chunks: ReadonlyArray<PatchChunk>
    }

const beginPatch = '*** Begin Patch'
const endPatch = '*** End Patch'
const endOfFile = '*** End of File'
const moveTo = '*** Move to: '
const addFile = '*** Add File: '
const deleteFile = '*** Delete File: '
const updateFile = '*** Update File: '

const headers = new Map<string, PatchHunk['kind']>([
  [addFile, 'add'],
  [deleteFile, 'delete'],
  [updateFile, 'update'],
])

const headerLength = (line: string) => line.indexOf(': ') + 2

const headerKind = (line: string) => headers.get(line.slice(0, headerLength(line)))

const invalidHunk = (line: number, message: string) =>
  new Error(`Invalid patch hunk on line ${line}: ${message}`)

const unwrapPatch = (text: string) => {
  const lines = text.trim().split(/\r?\n/)
  const first = lines[0]

  if (first && /^<<(?<quote>['"]?)EOF\k<quote>$/.test(first) && lines.at(-1)?.endsWith('EOF')) {
    return lines.slice(1, -1)
  }

  return lines
}

class PatchBody {
  private index = 0

  constructor(private readonly lines: ReadonlyArray<string>) {}

  get lineNumber() {
    return this.index + 2
  }

  peek() {
    return this.lines[this.index]
  }

  advance() {
    this.index += 1
  }
}

const readAdd = (body: PatchBody) => {
  const contents: Array<string> = []

  for (let line = body.peek(); line?.startsWith('+'); line = body.peek()) {
    body.advance()

    contents.push(`${line.slice(1)}\n`)
  }

  return contents.join('')
}

const isChunkHeader = (line: string) => line === '@@' || line.startsWith('@@ ')

const isChunkBoundary = (line: string) =>
  headerKind(line) || isChunkHeader(line) || line === endOfFile

const newChunkLines = () => ({
  before: new Array<string>(),
  after: new Array<string>(),
  unchanged: new Array<readonly [number, number]>(),
})

const addChunkLine = (
  { before, after, unchanged }: ReturnType<typeof newChunkLines>,
  line: string,
  lineNumber: number,
) => {
  const text = line.slice(1)

  switch (line[0]) {
    case '+':
      after.push(text)

      break
    case '-':
      before.push(text)

      break
    case ' ':
    case undefined:
      unchanged.push([before.length, after.length])

      before.push(text)

      after.push(text)

      break
    default:
      throw invalidHunk(
        lineNumber,
        `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
      )
  }
}

const readChunk = (body: PatchBody, opening: string): PatchChunk => {
  const context = opening.startsWith('@@ ') ? opening.slice(3) : undefined
  const lines = newChunkLines()

  if (isChunkHeader(opening)) {
    body.advance()
  }

  for (let line = body.peek(); line !== undefined; line = body.peek()) {
    if (isChunkBoundary(line.trimEnd())) {
      break
    }

    addChunkLine(lines, line, body.lineNumber)

    body.advance()
  }

  if (lines.before.length === 0 && lines.after.length === 0) {
    throw invalidHunk(body.lineNumber, 'Update hunk does not contain any lines.')
  }

  const endsHere = body.peek()?.trimEnd() === endOfFile

  if (endsHere) {
    body.advance()
  }

  return { context, ...lines, endOfFile: endsHere }
}

const readChunks = (body: PatchBody) => {
  const chunks: Array<PatchChunk> = []

  for (let line = body.peek(); line !== undefined; line = body.peek()) {
    const marker = line.trimEnd()

    if (headerKind(marker)) {
      break
    }

    if (chunks.length === 0 && marker === endOfFile) {
      body.advance()

      continue
    }

    if (!chunks.at(-1)?.endOfFile || isChunkHeader(marker)) {
      chunks.push(readChunk(body, marker))
    } else if (marker === '') {
      body.advance()
    } else {
      throw invalidHunk(
        body.lineNumber,
        `Expected update hunk to start with a @@ context marker, got: '${line}'`,
      )
    }
  }

  return chunks
}

const readUpdate = (body: PatchBody, path: string, headerLine: number): PatchHunk => {
  const move = body.peek()?.trimEnd()
  const destination = move?.startsWith(moveTo) ? move.slice(moveTo.length) : undefined

  if (destination !== undefined) {
    body.advance()
  }

  const chunks = readChunks(body)

  if (chunks.length === 0) {
    throw invalidHunk(headerLine, `Update file hunk for path '${path}' is empty`)
  }

  return { kind: 'update', path, moveTo: destination, chunks }
}

const readHunk = (body: PatchBody, line: string): PatchHunk => {
  const lineNumber = body.lineNumber
  const trimmed = line.trim()
  const kind = headerKind(trimmed)
  const path = trimmed.slice(headerLength(trimmed))

  body.advance()

  switch (kind) {
    case 'add':
      return { kind, path, contents: readAdd(body) }
    case 'delete':
      return { kind, path }
    case 'update':
      return readUpdate(body, path, lineNumber)
    default:
      throw invalidHunk(
        lineNumber,
        `'${trimmed}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
      )
  }
}

export const parsePatch = (text: string): ReadonlyArray<PatchHunk> => {
  const lines = unwrapPatch(text)

  if (lines[0]?.trim() !== beginPatch) {
    throw new Error(`Invalid patch: The first line of the patch must be '${beginPatch}'`)
  }

  if (lines.at(-1)?.trim() !== endPatch) {
    throw new Error(`Invalid patch: The last line of the patch must be '${endPatch}'`)
  }

  const body = new PatchBody(lines.slice(1, -1))
  const hunks: Array<PatchHunk> = []

  for (let line = body.peek(); line !== undefined; line = body.peek()) {
    hunks.push(readHunk(body, line))
  }

  if (hunks.length === 0) {
    throw new Error('No files were modified.')
  }

  return hunks
}
