import { AttachmentId } from '@harness/contracts/input-attachment'
import type { ImageMediaType, InputAttachment } from '@harness/contracts/input-attachment'

const vocabulary = [
  'ledger',
  'invoice',
  'reconcile',
  'balance',
  'account',
  'schema',
  'migration',
  'retry',
  'queue',
  'worker',
  'handler',
  'payload',
  'request',
  'boundary',
  'decoder',
  'snapshot',
  'projection',
  'cache',
  'index',
  'cursor',
  'session',
  'timeout',
  'fixture',
  'branch',
  'module',
  'service',
  'layer',
  'stream',
  'parser',
  'checksum',
  'tenant',
  'export',
  'report',
  'filter',
  'column',
  'record',
  'buffer',
  'signal',
  'window',
  'budget',
] as const

const verbs = [
  'reads',
  'writes',
  'checks',
  'moves',
  'keeps',
  'drops',
  'merges',
  'splits',
  'returns',
  'rejects',
  'updates',
  'renames',
] as const

const sources = [
  'packages/billing/src/invoice-ledger.ts',
  'packages/billing/src/balance-report.ts',
  'packages/billing/src/tenant-export.ts',
  'packages/billing/src/payment-retry.ts',
  'packages/storage/src/cursor-index.ts',
  'packages/storage/src/snapshot-cache.ts',
  'packages/storage/src/migration-queue.ts',
  'apps/console/src/ReportPage.tsx',
  'apps/console/src/LedgerTable.tsx',
  'apps/console/src/session-boundary.ts',
] as const

export const makeSyntheticText = (seed: number) => {
  let state = seed >>> 0

  const next = () => {
    state = (state + 0x6d_2b_79_f5) >>> 0

    let mixed = Math.imul(state ^ (state >>> 15), state | 1)

    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }

  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1))

  const pick = <A>(items: readonly [A, ...ReadonlyArray<A>]): A =>
    items[Math.floor(next() * items.length)] ?? items[0]

  const chance = (probability: number) => next() < probability

  const hex = (length: number) =>
    Array.from({ length }, () => Math.floor(next() * 16).toString(16)).join('')

  const uuid = () =>
    `${hex(8)}-${hex(4)}-4${hex(3)}-${pick(['8', '9', 'a', 'b'])}${hex(3)}-${hex(12)}`

  const sentence = () => {
    const words = Array.from({ length: between(5, 14) }, (_, index) =>
      index === 2 ? pick(verbs) : pick(vocabulary),
    )

    const text = words.join(' ')

    return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`
  }

  const prose = (size: number) => {
    const sentences: Array<string> = []
    let length = 0

    while (length < size) {
      const written = sentence()

      sentences.push(written)

      length += written.length + 1
    }

    return sentences.join(between(0, 3) === 0 ? '\n\n' : ' ')
  }

  const codeLine = () =>
    `  const ${pick(vocabulary)}${between(1, 9)} = ${pick(vocabulary)}.${pick(verbs)}(${pick(vocabulary)}, ${between(0, 999)})`

  const sourceText = (size: number) => {
    const lines = [`export const ${pick(vocabulary)}${pick(vocabulary)} = () => {`]
    let length = 0

    while (length < size) {
      const line = codeLine()

      lines.push(line)

      length += line.length + 1
    }

    return [...lines, '}'].join('\n')
  }

  const attachment = (name: string, mediaType: ImageMediaType, size: number): InputAttachment => {
    const sha256 = new Bun.CryptoHasher('sha256').update(`${seed}:${name}:${size}`).digest('hex')

    return { id: AttachmentId.make(sha256), name, mediaType, size, sha256 }
  }

  return {
    between,
    pick,
    chance,
    hex,
    uuid,
    prose,
    sourceText,
    attachment,
    source: () => pick(sources),
    word: () => pick(vocabulary),
  }
}
