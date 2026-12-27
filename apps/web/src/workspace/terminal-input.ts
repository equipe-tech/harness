import { terminalInputLimit } from '@harness/contracts/user-terminal'

const splitsPair = (data: string, at: number) => {
  const unit = data.charCodeAt(at - 1)

  return at < data.length && unit >= 0xd8_00 && unit <= 0xdb_ff
}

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
