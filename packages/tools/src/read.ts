import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'

import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Schema } from 'effect'

import { fileErrorMessage, hasFileErrorCode } from './file-error.ts'
import { filePath } from './file-path.ts'

const readLineLimit = 2000
const scanLimit = 8 * 1024 * 1024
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

const nextOffset = (next: number) => `Use offset=${next} to continue.`

class ReadWindow {
  private readonly lines: Array<Line> = []
  private readonly maxLines: number
  private readonly offset: number
  private readonly lineNumbers: boolean
  private current: Array<Buffer> = []
  private currentBytes = 0
  private total = 0
  private outputBytes = 0
  private oversized = 0
  private omitted = false

  constructor({ offset = 1, limit = readLineLimit, lineNumbers = false }: ReadOptions) {
    this.offset = offset
    this.maxLines = Math.min(limit, readLineLimit)
    this.lineNumbers = lineNumbers
  }

  private append(bytes: Buffer) {
    this.currentBytes += bytes.length

    if (this.total + 1 >= this.offset && this.currentBytes <= toolOutputLimit) {
      this.current.push(bytes)
    }
  }

  private endLine() {
    this.total += 1

    if (this.total >= this.offset) {
      const prefix = this.lineNumbers ? `${this.total}: ` : ''
      const bytes = this.currentBytes + Buffer.byteLength(prefix)

      if (this.outputBytes + bytes > toolOutputLimit) {
        this.omitted = true
        this.oversized = this.currentBytes
      } else {
        const raw = Buffer.concat(this.current, this.currentBytes)

        this.lines.push({ text: prefix + decodeText(raw), bytes })

        this.outputBytes += bytes
      }
    }

    this.current = []
    this.currentBytes = 0
  }

  push(chunk: Buffer) {
    let start = 0

    while (start < chunk.length) {
      if (
        this.omitted ||
        this.lines.length === this.maxLines ||
        this.outputBytes === toolOutputLimit
      ) {
        return true
      }

      const end = chunk.indexOf(10, start)

      if (end === -1) {
        this.append(chunk.subarray(start))

        break
      }

      this.append(chunk.subarray(start, end + 1))

      this.endLine()

      start = end + 1
    }

    return this.omitted && this.lines.length > 0
  }

  private validateEnd(end: 'eof' | 'window' | 'budget') {
    if (this.offset > Math.max(1, this.total) && end === 'eof') {
      throw new Error(`Offset ${this.offset} is beyond the end of the file (${this.total} lines).`)
    }

    if (end === 'budget' && !this.lines.length) {
      throw new Error(
        `Read reached the 8 MiB scan limit before completing line ${this.offset}. Use a smaller offset or a smaller file.`,
      )
    }
  }

  finish(end: 'eof' | 'window' | 'budget') {
    if (end === 'eof' && this.currentBytes > 0) {
      this.endLine()
    }

    this.validateEnd(end)

    if (this.oversized && !this.lines.length) {
      const next = end === 'eof' ? '' : ` ${nextOffset(this.offset + 1)}`

      return `[Line ${this.offset} is ${this.oversized} bytes and cannot fit the 50 KiB read limit.${next}]`
    }

    return end === 'eof' && !this.omitted ? this.content() : this.continueFrom(end)
  }

  private continueFrom(end: 'eof' | 'window' | 'budget') {
    const notice = () =>
      end === 'budget'
        ? '\n[8 MiB scan limit reached. No further line offset is available.]'
        : `\n[More lines exist. ${nextOffset(this.offset + this.lines.length)}]`

    while (
      this.lines.length > 1 &&
      this.outputBytes + Buffer.byteLength(notice()) > toolOutputLimit
    ) {
      this.outputBytes -= this.lines.pop()?.bytes ?? 0
    }

    return (
      this.content() +
      (this.outputBytes + Buffer.byteLength(notice()) <= toolOutputLimit ? notice() : '')
    )
  }

  private content() {
    return this.lines.map(({ text }) => text).join('')
  }
}

const decodeText = (bytes: Buffer) => {
  try {
    if (bytes.includes(0)) {
      throw new Error('NUL byte')
    }

    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (error) {
    throw new Error('File is binary or not UTF-8 text.', { cause: error })
  }
}

const readText = async (path: string, options: ReadOptions, signal: AbortSignal) => {
  const target = await realpath(path)

  await requireRegularFile(target)

  const chunks: AsyncIterable<Buffer> = createReadStream(target, { signal, end: scanLimit })
  const window = new ReadWindow(options)
  let scanned = 0
  let complete = false

  for await (const chunk of chunks) {
    const remaining = scanLimit - scanned

    complete ||= window.push(chunk.subarray(0, remaining))

    scanned += Math.min(chunk.length, remaining)

    if (chunk.length > remaining) {
      return window.finish('budget')
    }

    if (complete && scanned < scanLimit) {
      return window.finish('window')
    }
  }

  return window.finish(complete ? 'window' : 'eof')
}

export const read = defineTool({
  name: 'read',
  description:
    'Read a UTF-8 text file by relative or absolute path. Use offset and limit for line ranges, and lineNumbers to show line numbers. Continue from the offset in a truncated result. A line that fills the byte budget can be returned without a continuation notice.',
  inputSchema: readArguments,
  lockMode: 'shared',
  run: (args, { workingDirectory }) =>
    Effect.tryPromise({
      try: (signal) => readText(filePath(workingDirectory, args.path), args, signal),
      catch: (error) => {
        const reason =
          hasFileErrorCode(error, 'ENOENT') || hasFileErrorCode(error, 'ENOTDIR')
            ? 'File not found.'
            : fileErrorMessage(error)

        return new ToolFailure({ message: `Cannot read ${args.path}: ${reason}` })
      },
    }),
})
