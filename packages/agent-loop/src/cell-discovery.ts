import { Function as Fn, Option, Schema } from 'effect'
import type { JSValueHandle, QuickJS } from 'quickjs-wasi'

import type { HostMessage } from './cell-protocol.ts'

type Catalog = Extract<HostMessage, { _tag: 'Start' }>['tools']

const Term = Schema.NonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.makeFilter((term) => term.trim().length > 0),
)

const ToolSearch = Schema.Struct({
  query: Schema.optionalKey(Term),
  namespace: Schema.optionalKey(Term),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))),
}).check(Schema.makeFilter(({ query, namespace }) => Boolean(query || namespace)))

const decodeSearch = Schema.decodeOption(Schema.fromJsonString(ToolSearch), {
  onExcessProperty: 'error',
})

const terms = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

const namespaceOf = (name: string) => {
  const lower = name.toLowerCase()
  const start = lower.startsWith('mcp__') ? 5 : 0
  const separator = lower.indexOf(start ? '__' : '.', start)

  return separator > start ? lower.slice(start, separator) : undefined
}

const helpFor = ({ help }: Catalog[number]) => Buffer.from(help).toString('utf8')

const index = Fn.memoize((tools: Catalog) =>
  tools.map((tool) => {
    const help = helpFor(tool)
    const tokens = terms(help)
    const frequency = new Map<string, number>()

    for (const term of tokens) {
      frequency.set(term, (frequency.get(term) ?? 0) + 1)
    }

    const line = help.split('\n', 1)[0] ?? ''
    const signature = line.length <= 256 ? line : line.slice(0, 255) + '…'

    return {
      namespace: namespaceOf(tool.name),
      result: { name: tool.name, signature },
      length: tokens.length,
      frequency,
    }
  }),
)

const search = (tools: Catalog, { query, namespace, limit = 6 }: typeof ToolSearch.Type) => {
  const scope = namespace?.toLowerCase()
  const documents = index(tools).filter((doc) => !scope || scope === doc.namespace)

  if (query === undefined) {
    return documents.slice(0, limit).map(({ result }) => result)
  }

  if (documents.length === 0) {
    return []
  }

  const average = documents.reduce((sum, doc) => sum + doc.length, 0) / documents.length

  const weights = Array.from(new Set(terms(query)), (term) => {
    const matches = documents.filter(({ frequency }) => frequency.has(term)).length

    return { term, weight: Math.log((documents.length + 1) / (matches + 0.5)) }
  })

  const ranked = documents.map(({ length, frequency, result }) => {
    const normalization = 1.2 * (0.25 + (0.75 * length) / (average || 1))

    const score = weights.reduce((sum, { term, weight }) => {
      const count = frequency.get(term) ?? 0

      return sum + (weight * 2.2 * count) / (count + normalization)
    }, 0)

    return { result, score: result.name === query ? Infinity : score }
  })

  return ranked
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ result }) => result)
}

const byName = Fn.memoize((tools: Catalog) => new Map(tools.map((tool) => [tool.name, tool])))

export const cellDiscovery = (vm: QuickJS, tools: Catalog) => {
  let remaining = 8 * 1024 * 1024
  let searches = 32
  let previous: JSValueHandle | undefined

  const lookup = (argument: JSValueHandle, ranked: JSValueHandle) => {
    if (remaining <= 0 || !argument.isString) {
      return vm.false
    }

    const key = argument.toString()

    remaining -= 128 + Buffer.byteLength(key)

    if (remaining <= 0) {
      return vm.false
    }

    if (ranked.toBoolean()) {
      if (--searches < 0) {
        return vm.false
      }

      const request = decodeSearch(key)

      if (Option.isNone(request)) {
        return vm.undefined
      }

      return deliver(JSON.stringify(search(tools, request.value)))
    }

    const tool = byName(tools).get(key)

    if (!tool) {
      return vm.undefined
    }

    return deliver(tool.help)
  }

  const deliver = (value: string | SharedArrayBuffer) => {
    remaining -= typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength

    if (remaining < 0) {
      return vm.false
    }

    previous?.dispose()

    previous = vm.newString(typeof value === 'string' ? value : Buffer.from(value).toString('utf8'))

    return previous
  }

  return { lookup, [Symbol.dispose]: () => previous?.dispose() }
}
