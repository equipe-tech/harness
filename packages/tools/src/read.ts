import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Schema } from 'effect'

import { fileErrorMessage, hasFileErrorCode } from './file-error.ts'

const readLineLimit = 2000
const lineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

const readArguments = Schema.Struct({
  path: Schema.NonEmptyString.annotate({ description: 'Relative or absolute file path.' }),
  offset: Schema.optionalKey(
    lineNumber.annotate({ description: 'First line to read, starting at 1.' }),
  ),
  limit: Schema.optionalKey(
    lineNumber.annotate({ description: 'Maximum number of lines to read.' }),
  ),
  lineNumbers: Schema.optionalKey(
    Schema.Boolean.annotate({ description: 'Prefix each line with its number.' }),
  ),
})

type ReadOptions = typeof readArguments.Type

type Line = { readonly text: string; readonly bytes: number }

const requireRegularFile = async (path: string) => {
  const info = await stat(path)

  if (info.isDirectory()) {
    throw new Error('Path is a directory.')
  }

  if (!info.isFile()) {
    throw new Error('Path is not a regular file.')
  }
}

const continuation = (next: number, total: number) =>
  next <= total ? ` Use offset=${next} to continue.` : ''

const renderWindow = (
  offset: number,
  total: number,
  lines: Array<Line>,
  bytes: number,
  firstLineBytes: number,
) => {
  if (offset > Math.max(1, total)) {
    throw new Error(`Offset ${offset} is beyond the end of the file (${total} lines).`)
  }

  let next = offset + lines.length

  if (next > total) {
    return lines.map(({ text }) => text).join('')
  }

  const notice = () => {
    const remaining = total - next + 1

    return `\n[${remaining} more ${remaining === 1 ? 'line' : 'lines'} in file.${continuation(next, total)}]`
  }

  while (lines.length > 0 && bytes + Buffer.byteLength(notice()) > toolOutputLimit) {
    bytes -= lines.pop()?.bytes ?? 0

    next -= 1
  }

  if (lines.length === 0) {
    return `[Line ${offset} is ${firstLineBytes} bytes and cannot fit the 50 KiB read limit.${continuation(offset + 1, total)}]`
  }

  return lines.map(({ text }) => text).join('') + notice()
}

class ReadWindow {
  private readonly lines: Array<Line> = []
  private readonly maxLines: number
  private readonly offset: number
  private readonly lineNumbers: boolean
  private current = ''
  private currentBytes = 0
  private total = 0
  private outputBytes = 0
  private firstLineBytes = 0
  private hasText = false
  private full = false

  constructor({ offset = 1, limit = readLineLimit, lineNumbers = false }: ReadOptions) {
    this.offset = offset
    this.maxLines = Math.min(limit, readLineLimit)
    this.lineNumbers = lineNumbers
  }

  private get selected() {
    return !this.full && this.total + 1 >= this.offset && this.lines.length < this.maxLines
  }

  private append(text: string) {
    this.hasText ||= text.length > 0

    if (!this.selected) {
      return
    }

    this.currentBytes += Buffer.byteLength(text)

    if (this.currentBytes <= toolOutputLimit) {
      this.current += text
    }
  }

  private endLine() {
    if (this.selected) {
      const prefix = this.lineNumbers ? `${this.total + 1}: ` : ''
      const bytes = this.currentBytes + Buffer.byteLength(prefix)

      if (this.total + 1 === this.offset) {
        this.firstLineBytes = this.currentBytes
      }

      this.full = this.outputBytes + bytes > toolOutputLimit

      if (!this.full) {
        this.lines.push({ text: prefix + this.current, bytes })

        this.outputBytes += bytes
      }
    }

    this.total += 1
    this.current = ''
    this.currentBytes = 0
    this.hasText = false
  }

  push(text: string) {
    let start = 0

    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      this.append(text.slice(start, end + 1))

      this.endLine()

      start = end + 1
    }

    this.append(text.slice(start))
  }

  finish() {
    if (this.hasText) {
      this.endLine()
    }

    return renderWindow(this.offset, this.total, this.lines, this.outputBytes, this.firstLineBytes)
  }
}

const decodeText = (decoder: TextDecoder, chunk?: Uint8Array) => {
  try {
    if (chunk?.includes(0)) {
      throw new Error('NUL byte')
    }

    return decoder.decode(chunk, { stream: chunk !== undefined })
  } catch (error) {
    throw new Error('File is binary or not UTF-8 text.', { cause: error })
  }
}

const readText = async (path: string, options: ReadOptions, signal: AbortSignal) => {
  await requireRegularFile(path)

  const chunks: AsyncIterable<Uint8Array> = createReadStream(path, { signal })
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const window = new ReadWindow(options)

  for await (const chunk of chunks) {
    window.push(decodeText(decoder, chunk))
  }

  window.push(decodeText(decoder))

  return window.finish()
}

export const read = defineTool({
  name: 'read',
  description:
    'Read a UTF-8 text file by relative or absolute path. Use offset and limit for line ranges, and lineNumbers to show line numbers. Continue from the offset in a truncated result.',
  inputSchema: readArguments,
  lockMode: 'shared',
  run: (args, { workingDirectory }) =>
    Effect.tryPromise({
      try: (signal) => readText(resolve(workingDirectory, args.path), args, signal),
      catch: (error) => {
        const reason =
          hasFileErrorCode(error, 'ENOENT') || hasFileErrorCode(error, 'ENOTDIR')
            ? 'File not found.'
            : fileErrorMessage(error)

        return new ToolFailure({ message: `Cannot read ${args.path}: ${reason}` })
      },
    }),
})
