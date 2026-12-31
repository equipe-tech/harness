import { terminalInputLimit } from '@harness/contracts/user-terminal'

import { isHighSurrogate } from './chip-text.ts'

const splitsPair = (data: string, at: number) => at < data.length && isHighSurrogate(data, at - 1)

export const inputChunks = (data: string, limit = terminalInputLimit) => {
  const chunks: Array<string> = []

  let start = 0

  while (start < data.length) {
    const end = Math.min(start + limit, data.length)
    const at = splitsPair(data, end) ? end - 1 : end

    chunks.push(data.slice(start, at))

    start = at
  }

  return chunks
}
