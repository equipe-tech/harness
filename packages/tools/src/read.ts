import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Schema } from 'effect'

import { fileErrorMessage, hasFileErrorCode } from './file-error.ts'
import { fileIdentity, filePath } from './file-path.ts'

const readLineLimit = 2000
const bytesPerLineThreshold = 16
const scanBatch = 256 * 1024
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

type ReadEnd = 'eof' | 'window' | 'budget'

const nextOffset = (next: number) => `Use offset=${next} to continue.`

const newlineCount = (chunk: Uint8Array) => {
  let count = 0

  for (let index = 0; index < chunk.length; index++) {
    count += Number(chunk[index] === 10)
  }

  return count
}

class ReadWindow {
  private readonly lineSizes: Array<number> = []
  private readonly text: Array<string> = []
  private readonly maxLines: number
  private readonly offset: number
  private readonly lineNumbers: boolean
  private current: Array<Uint8Array> = []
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

  private addLine(bytes: number) {
    this.total++

    if (this.total < this.offset) {
      return false
    }

    const size = bytes + (this.lineNumbers ? `${this.total}: `.length : 0)

    if (this.outputBytes + size > toolOutputLimit) {
      this.omitted = true
      this.oversized = bytes

      return false
    }

    this.lineSizes.push(size)

    this.outputBytes += size

    return true
  }

  private decode(block: Uint8Array) {
    const bytes = this.current.length === 0 ? block : Buffer.concat([...this.current, block])

    this.text.push(decodeText(bytes))

    this.current = []
  }

  private complete() {
    return (
      this.omitted ||
      this.lineSizes.length === this.maxLines ||
      this.outputBytes === toolOutputLimit
    )
  }

  private seek(chunk: Uint8Array) {
    const target = this.offset - 1

    if (target - this.total > chunk.length / bytesPerLineThreshold) {
      const count = newlineCount(chunk)

      if (count < target - this.total) {
        this.total += count

        this.currentBytes =
          count > 0 ? chunk.length - chunk.lastIndexOf(10) - 1 : this.currentBytes + chunk.length

        return chunk.length
      }
    }

    let start = 0

    while (this.total < target) {
      const end = chunk.indexOf(10, start)

      if (end === -1) {
        this.currentBytes += chunk.length - start

        return chunk.length
      }

      this.total++

      this.currentBytes = 0

      start = end + 1
    }

    return start
  }

  push(chunk: Uint8Array) {
    const begin = this.seek(chunk)
    let cursor = begin
    let kept = begin

    while (cursor < chunk.length && !this.complete()) {
      const end = chunk.indexOf(10, cursor)

      if (end === -1) {
        break
      }

      if (this.addLine(this.currentBytes + end + 1 - cursor)) {
        kept = end + 1
      }

      cursor = end + 1

      this.currentBytes = 0
    }

    if (kept > begin) {
      this.decode(chunk.subarray(begin, kept))
    }

    if (cursor < chunk.length) {
      if (this.complete()) {
        return true
      }

      this.currentBytes += chunk.length - cursor

      if (this.currentBytes <= toolOutputLimit) {
        this.current.push(chunk.subarray(cursor))
      }
    }

    return this.omitted && this.lineSizes.length > 0
  }

  private validateEnd(end: ReadEnd) {
    if (this.offset > Math.max(1, this.total) && end === 'eof') {
      throw new Error(`Offset ${this.offset} is beyond the end of the file (${this.total} lines).`)
    }

    if (end === 'budget' && !this.lineSizes.length) {
      throw new Error(
        `Read reached the 8 MiB scan limit before completing line ${this.offset}. Use a smaller offset or a smaller file.`,
      )
    }
  }

  finish(end: ReadEnd) {
    if (end === 'eof' && this.currentBytes > 0 && this.addLine(this.currentBytes)) {
      this.decode(new Uint8Array())
    }

    this.validateEnd(end)

    if (this.oversized && !this.lineSizes.length) {
      const next = end === 'eof' ? '' : ` ${nextOffset(this.offset + 1)}`

      return `[Line ${this.offset} is ${this.oversized} bytes and cannot fit the 50 KiB read limit.${next}]`
    }

    return end === 'eof' && !this.omitted ? this.content() : this.continueFrom(end)
  }

  private continueFrom(end: ReadEnd) {
    const notice = () =>
      end === 'budget'
        ? '\n[8 MiB scan limit reached. No further line offset is available.]'
        : `\n[More lines exist. ${nextOffset(this.offset + this.lineSizes.length)}]`

    const count = this.lineSizes.length

    while (
      this.lineSizes.length > 1 &&
      this.outputBytes + Buffer.byteLength(notice()) > toolOutputLimit
    ) {
      this.outputBytes -= this.lineSizes.pop() ?? 0
    }

    return (
      this.content(this.lineSizes.length < count) +
      (this.outputBytes + Buffer.byteLength(notice()) <= toolOutputLimit ? notice() : '')
    )
  }

  private content(trimmed = false) {
    const text = this.text.join('')

    if (!this.lineNumbers && !trimmed) {
      return text
    }

    const lines = text.split('\n', this.lineSizes.length)

    const output = this.lineNumbers
      ? lines.map((line, index) => `${this.offset + index}: ${line}`)
      : lines

    return output.join('\n') + (text.endsWith('\n') || trimmed ? '\n' : '')
  }
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const decodeText = (bytes: Uint8Array) => {
  try {
    if (bytes.includes(0)) {
      throw new Error('NUL byte')
    }

    return utf8Decoder.decode(bytes)
  } catch (error) {
    throw new Error('File is binary or not UTF-8 text.', { cause: error })
  }
}

export const readTextStream = async (
  chunks: ReadableStream<Uint8Array>,
  options: ReadOptions,
  signal: AbortSignal,
) => {
  const reader = chunks.getReader()
  let cancelled: Promise<void> | undefined

  const cancel = () => {
    cancelled ??= reader.cancel(signal.reason)
  }

  signal.addEventListener('abort', cancel, { once: true })

  try {
    const window = new ReadWindow(options)
    let scanned = 0
    let available = scanBatch
    let complete = false

    for (;;) {
      signal.throwIfAborted()

      const { done, value } = await reader.read()

      signal.throwIfAborted()

      if (done) {
        return window.finish(complete ? 'window' : 'eof')
      }

      const length = Math.min(value.length, scanLimit - scanned)
      let start = 0

      while (!complete && start < length) {
        if (available === 0) {
          await new Promise<void>((resume) => {
            setImmediate(resume)
          })

          signal.throwIfAborted()

          available = scanBatch
        }

        const end = Math.min(length, start + available)

        complete = window.push(value.subarray(start, end))

        available -= end - start

        start = end
      }

      scanned += length

      if (value.length > length) {
        return window.finish('budget')
      }

      if (complete && scanned < scanLimit) {
        return window.finish('window')
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)

    cancel()

    await cancelled
  }
}

const readText = async (path: string, options: ReadOptions, signal: AbortSignal) => {
  const file = Bun.file(path)

  const info = await file.stat()

  if (info.isDirectory()) {
    throw new Error('Path is a directory.')
  }

  if (!info.isFile()) {
    throw new Error('Path is not a regular file.')
  }

  if (info.size > 0 && info.size <= scanBatch) {
    const bytes = await file.slice(0, scanBatch + 1).bytes()

    signal.throwIfAborted()

    if (bytes.length <= scanBatch) {
      const window = new ReadWindow(options)

      return window.finish(window.push(bytes) ? 'window' : 'eof')
    }
  }

  return readTextStream(file.slice(0, scanLimit + 1).stream(), options, signal)
}

export const read = defineTool({
  name: 'read',
  description:
    'Read a UTF-8 text file by relative or absolute path. Use offset and limit for line ranges, and lineNumbers to show line numbers. Continue from the offset in a truncated result. A line that fills the byte budget can be returned without a continuation notice.',
  inputSchema: readArguments,
  outputSchema: Schema.String,
  lockMode: 'shared',
  fileOperations: ({ path }) => [{ operation: 'Read', path: fileIdentity(path) }],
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
