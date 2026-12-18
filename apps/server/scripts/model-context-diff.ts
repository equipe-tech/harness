type Plain =
  | null
  | undefined
  | boolean
  | number
  | bigint
  | string
  | ReadonlyArray<Plain>
  | { readonly [key: string]: Plain }

type Difference = {
  readonly path: string
  readonly reference: string
  readonly candidate: string
  readonly at?: number
}

const missing = Symbol('missing')

const optionTags = new Set(['Some', 'None'])

const isOption = (value: unknown): value is { readonly _tag: string; readonly value?: unknown } =>
  typeof value === 'object' &&
  value !== null &&
  Object.getPrototypeOf(value) !== Object.prototype &&
  '_tag' in value &&
  optionTags.has(String(value._tag))

const plainPrimitive = (value: unknown): Plain => {
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'undefined':
      return value
    case 'function':
      return `<function ${value.name}>`
    case 'symbol':
      return value.toString()
    default:
      return null
  }
}

const isMap = (value: unknown): value is ReadonlyMap<unknown, unknown> =>
  Object.prototype.toString.call(value) === '[object Map]'

const isSet = (value: unknown): value is ReadonlySet<unknown> =>
  Object.prototype.toString.call(value) === '[object Set]'

const plainData = (value: unknown): Plain => {
  if (value === null || typeof value !== 'object') {
    return plainPrimitive(value)
  }

  if (Array.isArray(value)) {
    return value.map(plainData)
  }

  if (isMap(value)) {
    return {
      _tag: 'Map',
      entries: Array.from(value, ([key, entry]) => [plainData(key), plainData(entry)]),
    }
  }

  if (isSet(value)) {
    return { _tag: 'Set', values: Array.from(value, plainData) }
  }

  if (isOption(value)) {
    return value._tag === 'Some'
      ? { _tag: 'Some', value: plainData(value.value) }
      : { _tag: 'None' }
  }

  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plainData(entry)]))
}

const shown = 240

const render = (value: Plain | typeof missing) => {
  if (value === missing || value === undefined) {
    return value === missing ? '<missing>' : '<undefined>'
  }

  const text =
    JSON.stringify(value, (_key, entry: unknown) =>
      entry === undefined ? '<undefined>' : typeof entry === 'bigint' ? `${entry}n` : entry,
    ) ?? '<undefined>'

  return text.length > shown ? `${text.slice(0, shown)}...(${text.length} characters)` : text
}

const textDifference = (path: string, reference: string, candidate: string): Difference => {
  let at = 0

  while (at < reference.length && reference[at] === candidate[at]) {
    at += 1
  }

  const excerpt = (text: string) =>
    `${JSON.stringify(text.slice(Math.max(0, at - 40), at + 160))} (${text.length} characters)`

  return { path, at, reference: excerpt(reference), candidate: excerpt(candidate) }
}

const leafDifference = (path: string, reference: Plain, candidate: Plain): Difference =>
  typeof reference === 'string' && typeof candidate === 'string'
    ? textDifference(path, reference, candidate)
    : { path, reference: render(reference), candidate: render(candidate) }

const isRecord = (value: Plain): value is { readonly [key: string]: Plain } =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const arrayDifference = (
  path: string,
  reference: ReadonlyArray<Plain>,
  candidate: ReadonlyArray<Plain>,
): Difference | undefined => {
  const shared = Math.min(reference.length, candidate.length)

  for (let index = 0; index < shared; index += 1) {
    const found = firstDifference(reference[index], candidate[index], `${path}[${index}]`)

    if (found) {
      return found
    }
  }

  return reference.length === candidate.length
    ? undefined
    : {
        path: `${path}.length`,
        reference: `${reference.length}, next ${render(shared < reference.length ? reference[shared] : missing)}`,
        candidate: `${candidate.length}, next ${render(shared < candidate.length ? candidate[shared] : missing)}`,
      }
}

const recordDifference = (
  path: string,
  reference: { readonly [key: string]: Plain },
  candidate: { readonly [key: string]: Plain },
): Difference | undefined => {
  const keys = new Set([...Object.keys(reference), ...Object.keys(candidate)])

  for (const key of keys) {
    const at = `${path}.${key}`

    if (!Object.hasOwn(reference, key) || !Object.hasOwn(candidate, key)) {
      return {
        path: at,
        reference: render(Object.hasOwn(reference, key) ? reference[key] : missing),
        candidate: render(Object.hasOwn(candidate, key) ? candidate[key] : missing),
      }
    }

    const found = firstDifference(reference[key], candidate[key], at)

    if (found) {
      return found
    }
  }

  return undefined
}

const firstDifference = (
  reference: Plain,
  candidate: Plain,
  path = '$',
): Difference | undefined => {
  if (Array.isArray(reference) && Array.isArray(candidate)) {
    return arrayDifference(path, reference, candidate)
  }

  if (isRecord(reference) && isRecord(candidate)) {
    return recordDifference(path, reference, candidate)
  }

  return Object.is(reference, candidate) ? undefined : leafDifference(path, reference, candidate)
}

export const makeDifferenceLog = <Site extends object>(
  shown: number,
  values: 'hide' | 'show' = 'hide',
) => {
  const first: Array<Site & { readonly field: string } & Partial<Difference>> = []
  let compared = 0
  let differences = 0

  const compare = (
    where: Site,
    field: string,
    pair: { readonly reference: unknown; readonly candidate: unknown },
  ) => {
    compared += 1

    const found = firstDifference(plainData(pair.reference), plainData(pair.candidate))

    if (found === undefined) {
      return
    }

    differences += 1

    if (first.length < shown) {
      first.push(values === 'show' ? { ...where, field, ...found } : { ...where, field })
    }
  }

  return { compare, summary: () => ({ compared, differences, first }) }
}

export type DifferenceLog<Site extends object> = ReturnType<typeof makeDifferenceLog<Site>>
