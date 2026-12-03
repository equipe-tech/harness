import { isUtf8 } from 'node:buffer'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Schema } from 'effect'

import { fileErrorMessage, hasFileErrorCode } from './file-error.ts'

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

const readText = async (path: string, signal: AbortSignal) => {
  const info = await stat(path)

  if (info.isDirectory()) {
    throw new Error('Path is a directory.')
  }

  if (!info.isFile()) {
    throw new Error('Path is not a regular file.')
  }

  const bytes = await readFile(path, { signal })

  if (!isUtf8(bytes) || bytes.includes(0)) {
    throw new Error('File is binary or not UTF-8 text.')
  }

  return bytes.toString('utf8')
}

const selectLines = (
  text: string,
  { offset = 1, limit, lineNumbers }: typeof readArguments.Type,
) => {
  if (offset === 1 && limit === undefined && !lineNumbers) {
    return text
  }

  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []

  if (offset > Math.max(1, lines.length)) {
    throw new Error(`Offset ${offset} is beyond the end of the file (${lines.length} lines).`)
  }

  const start = offset - 1
  const selected = lines.slice(start, limit === undefined ? undefined : start + limit)

  return selected.map((line, index) => (lineNumbers ? `${offset + index}: ${line}` : line)).join('')
}

export const read = defineTool({
  name: 'read',
  description:
    'Read a UTF-8 text file by relative or absolute path. Use offset and limit for line ranges and lineNumbers to show line numbers.',
  inputSchema: readArguments,
  lockMode: 'shared',
  run: (args, { workingDirectory }) =>
    Effect.tryPromise({
      try: async (signal) =>
        selectLines(await readText(resolve(workingDirectory, args.path), signal), args),
      catch: (error) => {
        const reason =
          hasFileErrorCode(error, 'ENOENT') || hasFileErrorCode(error, 'ENOTDIR')
            ? 'File not found.'
            : fileErrorMessage(error)

        return new ToolFailure({ message: `Cannot read ${args.path}: ${reason}` })
      },
    }),
})
